// CRUD over the data: accounts, balances, transactions, categories, rules, figures, goals, capture ticks,
// profile and settings.

import { Hono } from 'hono';
import { z } from 'zod';
import { ACCOUNT_TYPE_META, balanceModeOf, sideOf, slugify } from '../../shared/accounts';
import type { AccountDetailResponse, BootstrapResponse, EnrichGroup, EnrichPreview, TransactionsResponse } from '../../shared/api';
import { addTags, appendNote, removeTags } from '../../shared/annotations';
import { CategoryIndex } from '../../shared/categories';
import { DIRECTOR_LOAN_MARKS } from '../../shared/company';
import { amountLimit, dateLimit, matchesAmount } from '../../shared/transaction-filters';
import { today } from '../../shared/dates';
import { catalogInstitution, findInstitution, INSTITUTION_CATALOG } from '../../shared/institutions';
import { cleanPayee, descriptionKey } from '../../shared/merchants';
import { fromMinor, isMoney, toMinor } from '../../shared/money';
import type { WithNotCounted } from '../../shared/not-counted';
import { compareValues, parseSortParam, type SortValue } from '../../shared/sort';
import { SPLIT_LINES } from '../../shared/splits';
import { needsExternalOptIn, providerFitsTask, TASKS, type TaskKind } from '../../shared/tasks';
import {
  AccountSchema,
  AccountTypeSchema,
  CategorySchema,
  CurrencySchema,
  EmploymentSchema,
  CompanySchema,
  COMPANY_MARKS,
  AgreementSchema,
  CoverageConfirmationSchema,
  FIGURE_KINDS,
  GoalSchema,
  BudgetSchema,
  SplitLineSchema,
  ISODateSchema,
  MoneySchema,
  PensionDetailsSchema,
  ProfileSchema,
  SA_STATUSES,
  RuleSchema,
  SettingsSchema,
  SlugSchema,
  WorkDetailSchema,
  PersonSchema,
  PERSON_IN,
  PERSON_OUT,
  type Account,
  type Company,
  type BalanceSnapshot,
  type Category,
  type CoverageConfirmation,
  type Figure,
  type Institution,
  type Person,
  type Rule,
  type Transaction,
  type SplitLine,
} from '../../shared/schema';
import { SYSTEM_CATEGORY_IDS } from '../../shared/categories';
import { demoAllowed, demoDestinations, demoPath, realAllowed } from '../../shared/demo-mask';
import { reportYear } from './report-period';
import { csvCell, isDemo, queryDate, readJson, type AppContext } from '../context';
import { categoriserFor, ruleCatches } from '../categoriser';
import { applyRule, enrich, reapply, salaryByPayroll, separateSides, stopsNaming } from '../enrich';
import { nowISO, randomHex } from '../fsutil';
import { balanceId, figureId, ruleId, transactionId } from '../ids';
import { categoryLines } from '../analytics/cashflow';
import { payerKey } from '../analytics/pay';
import { payeReference } from '../analytics/sources';
import { agreementsView, agreementView } from '../analytics/agreements';
import { termsView } from '../analytics/terms';
import { companiesView, companyView } from '../analytics/companies';
import { arrangementsInto } from '../analytics/arrangements';
import { taxDocuments } from '../analytics/taxdocuments';
import { matchEmployment } from '../employments';
import { StoreError } from '../store';
import { accountSummary, sampleDates } from '../analytics/estate';
import { liveFor } from '../feeds/live';
import { paidIn } from '../analytics/investments';
import { handoverOf } from '../analytics/handover';
import { categoriseQueue, payeeRuleMatch } from '../analytics/queue';
import { takesMinus } from '../../shared/saforms';
import { parseTaxYear } from '../../shared/uk';
import { entryKeysBefore } from '../analytics/sources';
import { taxReturn } from '../analytics/taxreturn';
import { ownCoverage } from '../analytics/coverage';
import { directorLoanView } from '../analytics/director-loan';
import { gbpMinor, rowGbp, unconverted, withNotCounted } from '../analytics/fx';

const NewAccountBody = z.object({
  name: z.string().min(1).max(120),
  type: AccountTypeSchema,
  id: SlugSchema.optional(),
  institutionId: SlugSchema.optional(),
  institutionName: z.string().max(120).optional(),
  currency: CurrencySchema.default('GBP'),
  last4: z
    .string()
    .regex(/^\d{2,6}$/)
    .optional(),
  openedOn: ISODateSchema.optional(),
  includeInNetWorth: z.boolean().optional(),
  aliases: z.array(z.string().max(80)).max(20).optional(),
  spaces: z.array(z.string().min(1).max(80)).max(30).optional(),
  notes: z.string().max(2000).optional(),
  pension: PensionDetailsSchema.optional(),
  flexibleIsa: z.boolean().optional(),
  interestRate: z.number().optional(),
  maturesOn: ISODateSchema.optional(),
  /** The company (companies.json) it belongs to: a company's own account, never in your estate. */
  companyId: SlugSchema.optional(),
  /** Held jointly: how much of it is yours (0.5 for half). Never on a company's account: the store refuses it. */
  ownershipShare: AccountSchema.shape.ownershipShare,
  /** Optional opening balance recorded as a manual snapshot. */
  balance: MoneySchema.optional(),
  balanceDate: ISODateSchema.optional(),
});

const AccountPatch = NewAccountBody.omit({ id: true, balance: true, balanceDate: true })
  .partial()
  .extend({
    // Without the default a new account takes: left out, it stays as it is.
    currency: CurrencySchema.optional(),
    // null clears each.
    institutionId: SlugSchema.optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
    pension: PensionDetailsSchema.optional().nullable(),
    status: z.enum(['open', 'closed']).optional(),
    openedOn: ISODateSchema.optional().nullable(),
    /** The last day it counts. Setting it closes the account; clearing it opens it again. */
    closedOn: ISODateSchema.optional().nullable(),
    balanceMode: z.enum(['ledger', 'market']).optional().nullable(),
    last4: z
      .string()
      .regex(/^\d{2,6}$/)
      .optional()
      .nullable(),
    /** The account it carries on from, and from which day (a product change under one number); null unlinks it. */
    continues: z.object({ accountId: SlugSchema, from: ISODateSchema }).optional().nullable(),
    /** null: yours again, not a company's. */
    companyId: SlugSchema.optional().nullable(),
    /** null, or 1: all yours again. */
    ownershipShare: AccountSchema.shape.ownershipShare.nullable(),
  });

const ManualBalance = z.object({
  date: ISODateSchema,
  balance: MoneySchema,
  contributions: MoneySchema.optional(),
  gain: MoneySchema.optional(),
  cash: MoneySchema.optional(),
  bonusToDate: MoneySchema.optional(),
  taxYearContributions: MoneySchema.optional(),
  taxYearInterest: MoneySchema.optional(),
  taxYear: z
    .string()
    .regex(/^\d{4}\/\d{2}$/)
    .optional(),
  annualIncome: MoneySchema.optional(),
  note: z.string().max(500).optional(),
  approximate: z.boolean().optional(),
});

const TxPatch = z.object({
  payee: z.string().max(120).optional().nullable(),
  category: z.string().max(64).optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  pending: z.boolean().optional(),
  // Corrections to what was read from the document: the previous value is kept in `corrections`.
  date: ISODateSchema.optional(),
  amount: MoneySchema.optional(),
  description: z.string().max(500).optional(),
  correctionNote: z.string().max(500).optional(),
  /** Split across categories (null removes the split). */
  splits: z.array(SplitLineSchema).min(SPLIT_LINES.min).max(SPLIT_LINES.max).optional().nullable(),
  /** Money with a company of yours (null takes the mark away): yours, so nothing else changes it. */
  company: z.object({ id: SlugSchema, as: z.enum(COMPANY_MARKS) }).optional().nullable(),
});

const PersonBody = z.object({
  id: SlugSchema.optional(),
  name: z.string().trim().min(1).max(120),
  /** The names their payments carry: added to the ones they have. */
  names: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  /** null forgets it. */
  relation: z.enum(['family', 'partner', 'friend', 'other']).optional().nullable(),
  usually: z.object({ in: z.enum(PERSON_IN).optional(), out: z.enum(PERSON_OUT).optional() }).optional(),
});

const DecisionsBody = z.object({
  decisions: z.array(z.object({ id: z.string(), category: z.string().min(1).max(64) })).max(5000),
  person: PersonBody.optional(),
  /** "Always": a rule for the payee, applied to the rows it matches. */
  rule: z
    .object({
      name: z.string().max(200).optional(),
      match: RuleSchema.shape.match,
      category: z.string().min(1).max(64),
    })
    .optional(),
});

/** Your choices on the preview of re-applying categorisation (`reapply`). */
const ReapplyBody = z.object({
  decided: z.array(z.object({ id: z.string(), category: z.string().min(1).max(64) })).max(20_000).optional(),
  skip: z.array(z.string()).max(20_000).optional(),
  rules: z.array(z.object({ name: z.string().max(200).optional(), match: RuleSchema.shape.match, category: z.string().min(1).max(64) })).max(500).optional(),
});

const NewTx = z.object({
  accountId: SlugSchema,
  date: ISODateSchema,
  amount: MoneySchema,
  description: z.string().min(1).max(500),
  category: z.string().optional(),
  notes: z.string().max(2000).optional(),
  tags: z.array(z.string()).optional(),
});

const FigureBody = z.object({
  kind: z.enum(FIGURE_KINDS),
  label: z.string().min(1).max(200),
  amount: MoneySchema,
  taxYear: z
    .string()
    .regex(/^\d{4}\/\d{2}$/)
    .optional(),
  periodStart: ISODateSchema.optional(),
  periodEnd: ISODateSchema.optional(),
  date: ISODateSchema.optional(),
  accountId: SlugSchema.optional(),
  payer: z.string().max(200).optional(),
  payerReference: z.string().max(100).optional(),
  taxCode: z.string().max(20).optional(),
  paidBy: z.string().max(200).optional(),
  work: WorkDetailSchema.optional(),
  notes: z.string().max(2000).optional(),
});

/** `null` in a patch clears the field. */
/**
 * Split lines must add up to the payment, each with its sign, in spending or income categories. A
 * transfer between your accounts is not split.
 */
export function checkSplits(lines: SplitLine[], amount: number, t: Pick<Transaction, 'transferGroup' | 'company'>, cats: CategoryIndex): void {
  if (t.transferGroup) throw new StoreError('A transfer between your accounts cannot be split.');
  if (t.company && DIRECTOR_LOAN_MARKS.has(t.company.as)) throw new StoreError('Money paid for or lent to your company is not your spending, so it cannot be split across categories: take its mark away first.');
  for (const l of lines) {
    const kind = cats.kindOf(l.category);
    if (kind !== 'expense' && kind !== 'income') throw new StoreError(`"${cats.name(l.category)}" is not a spending or income category.`);
    if (l.amount === 0 || Math.sign(l.amount) !== Math.sign(amount)) throw new StoreError('Each line has an amount, signed like the payment.');
  }
  const sum = lines.reduce((s, l) => s + toMinor(l.amount), 0);
  if (sum !== toMinor(amount)) throw new StoreError(`The lines add up to ${fromMinor(sum).toFixed(2)}, not ${amount.toFixed(2)}.`);
}

function applyNulls<T extends Record<string, unknown>>(patch: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) out[k] = v === null ? undefined : v;
  return out;
}

const TX_SORT_KEYS = ['date', 'amount', 'payee', 'account', 'category'] as const;

/**
 * Order transactions by `sort` (`<key>_<asc|desc>`; newest first by default). Blank values (an
 * uncategorised category) go last either way; ties fall back to newest first, then id, so paging is
 * deterministic.
 */
export function sortTransactions(ctx: AppContext, list: Transaction[], sort: string | undefined): Transaction[] {
  const parsed = parseSortParam(sort);
  const { key, dir } = parsed && (TX_SORT_KEYS as readonly string[]).includes(parsed.key) ? parsed : { key: 'date', dir: 'desc' as const };
  const cats = new CategoryIndex(ctx.store.categories);
  const value = (t: Transaction): SortValue => {
    switch (key) {
      case 'amount':
        return t.amount;
      case 'payee':
        return t.payee ?? t.description;
      case 'account':
        return ctx.store.account(t.accountId)?.name ?? t.accountId;
      case 'category':
        return t.category ? cats.path(t.category) : undefined;
      default:
        return t.date;
    }
  };
  return list
    .map((t) => ({ t, v: value(t) }))
    .sort((a, b) => compareValues(a.v, b.v, dir) || b.t.date.localeCompare(a.t.date) || a.t.id.localeCompare(b.t.id))
    .map((x) => x.t);
}

export function filterTransactions(ctx: Pick<AppContext, 'store'>, q: Record<string, string | undefined>): Transaction[] {
  const from = dateLimit(q.from);
  const to = dateLimit(q.to);
  const accounts = q.accounts ? new Set(q.accounts.split(',')) : null;
  const ids = q.ids ? new Set(q.ids.split(',')) : null;
  const categories = q.categories ? new Set(q.categories.split(',')) : null;
  const cats = new CategoryIndex(ctx.store.categories);
  const text = q.q?.trim().toLowerCase();
  const min = amountLimit(q.min);
  const max = amountLimit(q.max);
  const minPence = min === undefined ? undefined : toMinor(min);
  const maxPence = max === undefined ? undefined : toMinor(max);
  const tag = q.tag?.toLowerCase();
  // Yours, unless accounts are named: a company's account is listed only when asked for by name
  // (its own page), and never by an unfiltered list.
  const rows = accounts ? ctx.store.transactionsOf(accounts) : ctx.store.transactions();
  return rows.filter((t) => {
    if (ids && !ids.has(t.id)) return false;
    if (from && t.date < from) return false;
    if (to && t.date > to) return false;
    if (accounts && !accounts.has(t.accountId)) return false;
    if (categories) {
      // A split payment is in each of its lines' categories.
      const ids = [t.category ?? 'uncategorised', ...(t.splits ?? []).map((l) => l.category)];
      if (!ids.some((id) => categories.has(id) || categories.has(cats.groupOf(id)?.id ?? ''))) return false;
    }
    if (q.direction === 'in' && t.amount < 0) return false;
    if (q.direction === 'out' && t.amount >= 0) return false;
    if (q.transfers === 'exclude' && (t.transferGroup || cats.kindOf(t.category) === 'transfer')) return false;
    if (q.transfers === 'only' && !(t.transferGroup || cats.kindOf(t.category) === 'transfer')) return false;
    if (min !== undefined || max !== undefined) {
      // The bounds are pounds, whatever the account is in; an amount with no exchange rate is in no range of them.
      const pence = gbpMinor(t, ctx.store.account(t.accountId), ctx.store);
      if (!matchesAmount(pence, minPence, maxPence)) return false;
    }
    if (tag && !t.tags?.some((x) => x.toLowerCase() === tag)) return false;
    if (q.source && t.source.importId !== q.source) return false;
    // Paid in another currency (a card abroad): the original amount's currency.
    if (q.currency && t.original?.currency !== q.currency.toUpperCase()) return false;
    if (text) {
      // What other documents called it too: a statement's "Outgoing transaction" is found as "Example Cafe".
      const said = (t.seenIn ?? []).map((x) => x.said?.description ?? '').join(' ');
      const hay = `${t.description} ${t.payee ?? ''} ${t.merchant?.name ?? ''} ${said} ${t.notes ?? ''} ${t.reference ?? ''} ${t.counterpartyName ?? ''} ${(t.tags ?? []).join(' ')} ${t.amount.toFixed(2)}`.toLowerCase();
      if (!text.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

export function dataRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const { store } = ctx;
  /** On demo data, a destination known by its address goes out by a name (shared/demo-mask.ts), and comes back as itself. */
  const destinations = () => demoDestinations(ctx.models.registry.list().map((p) => p.meta));
  const settingsShown = () => {
    const allowed = store.settings.models.allowedDestinations;
    return allowed && isDemo(ctx) ? { ...store.settings, models: { ...store.settings.models, allowedDestinations: demoAllowed(allowed, destinations()) } } : store.settings;
  };
  /** Your categories are for your rows: a company's row takes none (docs/INGESTION.md, "Company accounts"). */
  const refuseCompanyCategory = (accountId: string) => {
    const account = store.account(accountId);
    if (account?.companyId) throw new StoreError(`${account.name} is a company’s own account: its rows take no category of yours.`);
  };

  app.get('/bootstrap', (c) => {
    const demo = isDemo(ctx);
    const body: BootstrapResponse = {
      profile: store.profile,
      settings: settingsShown(),
      accounts: store.accounts,
      institutions: store.institutions,
      categories: store.categories,
      rules: store.rules,
      goals: store.goals,
      budgets: store.budgets,
      csvProfiles: store.csvProfiles,
      earmarks: store.earmarks?.pots.map((p) => ({ id: p.id, name: p.name })) ?? [],
      user: ctx.auth.sessionFrom(c)?.user ?? null,
      // The public is not told where anything is on the server, not even by a folder's own name.
      dataDir: ctx.publicDemo ? '' : demo ? demoPath(ctx.config.dataDir) : ctx.config.dataDir,
      inboxDir: ctx.publicDemo ? '' : demo ? demoPath(ctx.config.inboxDir) : ctx.config.inboxDir,
      demo,
      ...(ctx.publicDemo ? { publicDemo: true } : {}),
    };
    return c.json(body);
  });

  app.get('/institutions/catalog', (c) => c.json(INSTITUTION_CATALOG.map(({ match: _m, ...rest }) => rest)));

  // ─── Accounts ────────────────────────────────────────────────────────────────────────────────

  app.get('/accounts', (c) => c.json(ctx.analytics.accountSummaries(ctx.feeds.liveOverrides())));

  app.post('/accounts', async (c) => {
    const body = await readJson(c, NewAccountBody);
    let institutionId = body.institutionId;
    if (!institutionId && body.institutionName) {
      const cat = findInstitution(body.institutionName);
      institutionId = cat?.id ?? store.institutionNamed(body.institutionName)?.id ?? slugify(body.institutionName, store.institutionIds());
    }
    const institutions: Institution[] = [];
    if (institutionId && !store.institution(institutionId)) {
      const cat = catalogInstitution(institutionId);
      institutions.push({
        id: institutionId,
        name: cat?.name ?? body.institutionName ?? institutionId,
        kind: cat?.kind ?? 'bank',
        ...(cat?.fscsGroup ? { fscsGroup: cat.fscsGroup } : {}),
      });
    }
    const stamp = nowISO();
    const details: Omit<Account, 'id'> = {
      name: body.name,
      type: body.type,
      currency: body.currency,
      status: 'open',
      aliases: body.aliases ?? [],
      // A company's account is never in your estate: given as true, the store refuses it (a 400).
      includeInNetWorth: body.includeInNetWorth ?? (body.companyId ? false : ACCOUNT_TYPE_META[body.type].defaultInNetWorth),
      ...(body.companyId ? { companyId: body.companyId } : {}),
      ...(body.ownershipShare !== undefined && body.ownershipShare !== 1 ? { ownershipShare: body.ownershipShare } : {}),
      createdAt: stamp,
      updatedAt: stamp,
      ...(institutionId ? { institutionId } : {}),
      ...(body.last4 ? { last4: body.last4 } : {}),
      ...(body.openedOn ? { openedOn: body.openedOn } : {}),
      ...(body.spaces?.length ? { spaces: body.spaces } : {}),
      ...(body.notes ? { notes: body.notes } : {}),
      ...(body.pension ? { pension: body.pension } : {}),
      ...(body.flexibleIsa !== undefined ? { flexibleIsa: body.flexibleIsa } : {}),
      ...(body.interestRate !== undefined ? { interestRate: body.interestRate } : {}),
      ...(body.maturesOn ? { maturesOn: body.maturesOn } : {}),
    };
    // Kept as it is until its balance is recorded.
    const hold = new Set<string>();
    try {
      // Unique among every account's ids, a company's too, as they are when it is written: one an import
      // adds meanwhile keeps its own.
      const account = await store.addAccount((taken) => ({ id: body.id && !taken.includes(body.id) ? body.id : slugify(body.id ?? `${institutionId ?? ''} ${body.name}`, taken), ...details }), `account: add ${body.name}`, { institutions, hold });
      if (body.balance !== undefined) {
        const date = body.balanceDate ?? today();
        await store.addBalances(
          [{ id: balanceId(account.id, date, body.balance, 'manual', stamp), accountId: account.id, date, balance: body.balance, currency: body.currency, kind: 'manual', dateSource: 'manual', source: {}, createdAt: stamp, ...(date === stamp.slice(0, 10) ? { at: stamp } : {}) }],
          `balance: ${account.name} ${date}`,
        );
      }
      return c.json(account, 201);
    } finally {
      store.releaseAccounts(hold);
    }
  });

  app.get('/accounts/:id', (c) => {
    const account = store.account(c.req.param('id'));
    if (!account) throw new StoreError('Unknown account', 404);
    // A company's account is worked out over its company's accounts alone (company-accounts.ts).
    const engine = ctx.analytics.engineFor(account.id);
    const first = engine.firstDataDate(account.id);
    const series = first ? (account.companyId ? sampleDates(first, today()) : ctx.analytics.estateSeries(first, today()).dates).map((d) => ({ date: d, value: engine.balanceOn(account.id, d)?.value ?? null })) : [];
    // The account it carries on from, and the one that carries on from it (docs/FORMULAS.md §9).
    const carriesOnFrom = handoverOf(store, engine, account) ?? undefined;
    const successor = store.accountsBeside(account.id).find((a) => a.continues?.accountId === account.id);
    const carriedOnAs = successor ? (handoverOf(store, engine, successor) ?? undefined) : undefined;
    // Today's value and paid in count a live reading that stands for today (FORMULAS.md §9, "Live readings").
    const mine = liveFor(ctx.feeds.liveOverrides(), account.id);
    const paid = balanceModeOf(account) === 'market' ? (mine?.contributions !== undefined ? { amount: mine.contributions, source: 'provider' as const, asOf: today() } : paidIn(store, engine, account)) : null;
    const body: AccountDetailResponse = {
      account,
      ...(carriesOnFrom || carriedOnAs ? { links: { ...(carriesOnFrom ? { carriesOnFrom } : {}), ...(carriedOnAs ? { carriedOnAs } : {}) } } : {}),
      summary: accountSummary(store, engine, account, today(), mine),
      balances: store.balances(account.id),
      holdings: store.holdings(account.id),
      series,
      gaps: engine.gaps(account.id),
      figures: store.figuresOf(account.id),
      imports: store.imports
        .filter((i) => i.result?.accountIds.includes(account.id))
        .map((i) => ({ id: i.id, fileName: i.fileName, ...(i.label ? { label: i.label.text } : {}), documentId: i.documentId, ...(i.committedAt ? { committedAt: i.committedAt } : {}) })),
      ...(paid ? { paidIn: paid } : {}),
      ...(account.companyId ? { coverage: ownCoverage(store, account) } : {}),
      ...(ACCOUNT_TYPE_META[account.type].derived ? { directorLoan: directorLoanView(store, engine, account, today()) } : {}),
    };
    return c.json(body);
  });

  app.patch('/accounts/:id', async (c) => {
    const id = c.req.param('id');
    if (!store.account(id)) throw new StoreError('Unknown account', 404);
    const body = await readJson(c, AccountPatch);
    const { institutionName, ...rest } = body;
    // Worked out from the account as it is when it is written: deleted or changed meanwhile, it is not put back as it was read.
    const patched = (account: Account, institutionId?: string): Account => {
      const merged = { ...account, ...applyNulls(rest), ...(institutionId ? { institutionId } : {}) } as Record<string, unknown>;
      if (merged.ownershipShare === 1) merged.ownershipShare = undefined;
      for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
      // A closing date closes the account, and clearing it opens it again, unless the status is given.
      if (body.closedOn !== undefined && body.status === undefined) merged.status = body.closedOn ? 'closed' : 'open';
      const opened = merged.openedOn as string | undefined;
      const closed = merged.closedOn as string | undefined;
      if (opened && closed && closed < opened) throw new StoreError('It cannot close before it opened.', 400);
      if (closed && closed > today()) throw new StoreError('The closing date is in the future.', 400);
      if (body.continues) {
        const older = store.account(body.continues.accountId);
        if (!older || older.id === account.id) throw new StoreError('It can only carry on from another of your accounts.', 400);
        if (older.continues?.accountId === account.id) throw new StoreError(`${older.name} carries on from this account already.`, 400);
        if (older.closedOn && older.closedOn >= body.continues.from) throw new StoreError(`${older.name} was still open on that day.`, 400);
      }
      return merged as Account;
    };
    let institutionId: string | undefined;
    if (institutionName && !body.institutionId) {
      // Refused before its provider is added, when it would be.
      const now = store.account(id);
      if (!now) throw new StoreError('Unknown account', 404);
      patched(now);
      const cat = findInstitution(institutionName);
      institutionId = cat?.id ?? store.institutionNamed(institutionName)?.id ?? slugify(institutionName, store.institutionIds());
      if (!store.institution(institutionId)) await store.upsertInstitution({ id: institutionId, name: cat?.name ?? institutionName, kind: cat?.kind ?? 'bank', ...(cat?.fscsGroup ? { fscsGroup: cat.fscsGroup } : {}) });
    }
    let account!: Account;
    let merged!: Account;
    await store.updateAccount(id, (current) => {
      account = current;
      merged = patched(current, institutionId);
      return merged;
    });
    // Given to a company, or back to you: its rows are worked out again as their new side's, and
    // any transfer linking them across the line is unlinked (enrich.ts, separateSides). Part of the
    // same request: if that fails, the account goes back to its side and its rows with it, and the
    // request says so, so it is never left on one side with its rows worked out for the other.
    if (sideOf(merged) !== sideOf(account)) {
      try {
        await separateSides(store, account.id);
      } catch (err) {
        const why = (err as Error).message;
        let back = true;
        try {
          await store.updateAccount(id, () => account, `account: ${account.name} kept as it was (its rows could not be worked out again)`);
          await separateSides(store, account.id);
        } catch {
          back = false;
        }
        throw new StoreError(
          back
            ? `${account.name} was not moved: its rows could not be worked out again for its new side (${why}). It is as it was.`
            : `${account.name} could not be moved, nor put back as it was (${why}). Open it and choose whose it is again.`,
          500,
        );
      }
    }
    return c.json(store.account(id) ?? merged);
  });

  // A company's own accounts, each company on its own: never in a personal figure.
  app.get('/company-accounts', (c) => c.json(ctx.analytics.companyAccountGroups()));

  app.delete('/accounts/:id', async (c) => {
    await store.deleteAccount(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.patch('/institutions/:id', async (c) => {
    const inst = store.institution(c.req.param('id'));
    if (!inst) throw new StoreError('Unknown institution', 404);
    const body = await readJson(c, z.object({ name: z.string().min(1).optional(), fscsGroup: z.string().optional().nullable(), notes: z.string().optional() }));
    const next = { ...inst, ...applyNulls(body) } as Record<string, unknown>;
    for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
    await store.upsertInstitution(next as typeof inst);
    return c.json(next);
  });

  // ─── Balances & holdings ─────────────────────────────────────────────────────────────────────

  app.post('/accounts/:id/balances', async (c) => {
    const account = store.account(c.req.param('id'));
    if (!account) throw new StoreError('Unknown account', 404);
    const body = await readJson(c, ManualBalance);
    const stamp = nowISO();
    const snap: BalanceSnapshot = {
      id: balanceId(account.id, body.date, body.balance, 'manual', stamp),
      accountId: account.id,
      currency: account.currency,
      kind: 'manual',
      dateSource: 'manual',
      source: {},
      createdAt: stamp,
      ...body,
      // A balance you give for today is as of now, not the day's close (docs/FORMULAS.md §9).
      ...(body.date === stamp.slice(0, 10) ? { at: stamp } : {}),
    };
    await store.addBalances([snap], `balance: ${account.name} ${body.date}`);
    return c.json(snap, 201);
  });

  app.patch('/balances/:id', async (c) => {
    const body = await readJson(c, ManualBalance.partial());
    const was = store.balance(c.req.param('id'));
    // A figure you change is yours, whatever document it came with; a new date loses the time it was seen.
    const yours = was && body.balance !== undefined && toMinor(body.balance) !== toMinor(was.balance) && was.kind !== 'manual' ? { enteredBy: 'user' as const } : {};
    const moved = was && body.date !== undefined && body.date !== was.date ? { at: undefined } : {};
    return c.json(await store.updateBalance(c.req.param('id'), { ...body, ...yours, ...moved }, 'balance: edit'));
  });

  app.delete('/balances/:id', async (c) => {
    await store.deleteBalance(c.req.param('id'), 'balance: delete');
    return c.json({ ok: true });
  });

  app.delete('/holdings/:id', async (c) => {
    await store.deleteHoldings(c.req.param('id'), 'holdings: delete');
    return c.json({ ok: true });
  });

  // ─── Transactions ────────────────────────────────────────────────────────────────────────────

  app.get('/transactions', (c) => {
    const q = c.req.query();
    const list = filterTransactions(ctx, q);
    const sorted = sortTransactions(ctx, list, q.sort);
    const limit = Math.min(Number(q.limit ?? 500), 10_000);
    const offset = Number(q.offset ?? 0);
    let inMinor = 0;
    let outMinor = 0;
    for (const t of list) {
      if (t.amount >= 0) inMinor += rowGbp(store, t);
      else outMinor += rowGbp(store, t);
    }
    const body: TransactionsResponse & WithNotCounted = {
      total: list.length,
      sum: { in: fromMinor(inMinor), out: fromMinor(outMinor), net: fromMinor(inMinor + outMinor) },
      items: sorted.slice(offset, offset + limit),
      ...withNotCounted(unconverted(store, list)),
    };
    return c.json(body);
  });

  app.get('/transactions/export.csv', (c) => {
    const list = filterTransactions(ctx, c.req.query()).sort((a, b) => a.date.localeCompare(b.date));
    const cats = new CategoryIndex(store.categories);
    const esc = csvCell;
    const header = ['date', 'account', 'amount', 'currency', 'description', 'payee', 'category', 'group', 'notes', 'tags', 'id'];
    // Filters select payments. Export all their lines so category totals and the payment total both survive.
    const rows = list.flatMap((payment) =>
      categoryLines(payment, store).map((t, i) => {
        const note = t === payment ? undefined : payment.splits?.[i]?.note;
        const notes = note ? appendNote(t.notes, note) : t.notes;
        return [t.date, store.account(t.accountId)?.name ?? t.accountId, t.amount.toFixed(2), t.currency, t.description, t.payee, cats.name(t.category), cats.groupOf(t.category)?.name, notes, (t.tags ?? []).join(' '), t.id]
          .map(esc)
          .join(',');
      }),
    );
    return new Response([header.join(','), ...rows].join('\n') + '\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="transactions-${today()}.csv"` },
    });
  });

  app.post('/transactions', async (c) => {
    const body = await readJson(c, NewTx);
    const account = store.account(body.accountId);
    if (!account) throw new StoreError('Unknown account', 404);
    if (body.category) refuseCompanyCategory(account.id);
    let occurrence = 0;
    let id = transactionId(account.id, body.date, body.amount, body.description, occurrence);
    while (store.transaction(id)) id = transactionId(account.id, body.date, body.amount, body.description, ++occurrence);
    const tx: Transaction = {
      id,
      accountId: account.id,
      date: body.date,
      amount: body.amount,
      currency: account.currency,
      description: body.description,
      payee: cleanPayee(body.description),
      source: {},
      createdAt: nowISO(),
      ...(body.category ? { category: body.category, categorisedBy: 'user' as const } : {}),
      ...(body.notes ? { notes: body.notes } : {}),
      ...(body.tags?.length ? { tags: body.tags } : {}),
    };
    await store.addTransactions([tx], `transaction: add ${body.description}`);
    return c.json(tx, 201);
  });

  app.patch('/transactions/:id', async (c) => {
    const { correctionNote, ...body } = await readJson(c, TxPatch);
    const current = store.transaction(c.req.param('id'));
    if (!current) throw new StoreError('Unknown transaction', 404);
    if (body.category || body.splits) refuseCompanyCategory(current.accountId);
    const patch = applyNulls(body) as Partial<Transaction>;
    if (body.tags) patch.tags = body.tags.length ? addTags([], body.tags) : undefined;
    // A mark you set or take away is yours: the store checks it fits the row (shared/company.ts).
    if (body.company !== undefined) patch.company = body.company ? { id: body.company.id, as: body.company.as, setBy: 'user' } : undefined;
    // A coding in a company's books is for a row paid for that company: a mark changed otherwise takes it away (docs/DATA_FORMAT.md).
    if (body.company !== undefined && current.books && !(body.company?.as === 'paid-for' && body.company.id === current.company?.id)) patch.books = undefined;
    const cats = body.splits || 'category' in body ? new CategoryIndex(store.categories) : undefined;
    if (body.splits) checkSplits(body.splits, body.amount ?? current.amount, { transferGroup: current.transferGroup, company: 'company' in patch ? patch.company : current.company }, cats!);
    // A corrected amount the lines no longer add up to takes the split away: split it again.
    if (body.amount !== undefined && body.splits === undefined && current.splits && current.splits.reduce((s, l) => s + toMinor(l.amount), 0) !== toMinor(body.amount)) patch.splits = undefined;
    if ('category' in body) {
      patch.categorisedBy = body.category ? 'user' : undefined;
      patch.ruleId = undefined;
      if (stopsNaming(current, body.category, cats!)) patch.counterpartyAccountId = undefined;
    }
    if ('payee' in body) patch.payeeSetBy = body.payee ? 'user' : undefined;
    const at = nowISO();
    const corrections = (['date', 'amount', 'description'] as const)
      .filter((f) => body[f] !== undefined && body[f] !== current[f])
      .map((f) => ({ field: f, from: current[f], to: body[f]!, at, ...(correctionNote ? { note: correctionNote } : {}) }));
    if (corrections.length) patch.corrections = [...(current.corrections ?? []), ...corrections];
    const [updated] = await store.updateTransactions([{ id: c.req.param('id'), patch }], `transaction: edit ${c.req.param('id')}`);
    return c.json(updated);
  });

  app.post('/transactions/bulk', async (c) => {
    const body = await readJson(
      c,
      z.object({
        ids: z.array(z.string()).min(1).max(5000),
        category: z.string().optional().nullable(),
        addTags: z.array(z.string().max(40)).max(20).optional(),
        removeTags: z.array(z.string().max(40)).max(20).optional(),
        /** Replaces each one's notes ("" takes them away). */
        notes: z.string().max(2000).optional(),
        /** Added to each one's notes on a line of its own (shared/annotations.ts). */
        appendNotes: z.string().min(1).max(2000).optional(),
        /** Mark each as money with a company of yours (null takes the mark away). Every one must fit, or none changes. */
        company: z.object({ id: SlugSchema, as: z.enum(COMPANY_MARKS) }).optional().nullable(),
      }),
    );
    if (body.notes !== undefined && body.appendNotes !== undefined) throw new StoreError('Replace the notes or add to them, not both.');
    const cats = body.category !== undefined ? new CategoryIndex(store.categories) : undefined;
    const updates = body.ids.map((id) => {
      const t = store.transaction(id);
      if (!t) throw new StoreError(`Unknown transaction ${id}`, 404);
      if (body.category) refuseCompanyCategory(t.accountId);
      const patch: Partial<Transaction> = {};
      if (body.category !== undefined) {
        patch.category = body.category ?? undefined;
        patch.categorisedBy = body.category ? 'user' : undefined;
        patch.ruleId = undefined;
        if (stopsNaming(t, body.category, cats!)) patch.counterpartyAccountId = undefined;
      }
      if (body.addTags || body.removeTags) {
        const tags = removeTags(addTags(t.tags, body.addTags ?? []), body.removeTags ?? []);
        patch.tags = tags.length ? tags : undefined;
      }
      if (body.notes !== undefined) patch.notes = body.notes.trim() || undefined;
      if (body.company !== undefined) patch.company = body.company ? { id: body.company.id, as: body.company.as, setBy: 'user' } : undefined;
      if (body.company !== undefined && t.books && !(body.company?.as === 'paid-for' && body.company.id === t.company?.id)) patch.books = undefined;
      if (body.appendNotes !== undefined) {
        const notes = appendNote(t.notes, body.appendNotes);
        if (notes.length > 4000) throw new StoreError(`The notes on ${t.description} would be too long: shorten them first.`);
        patch.notes = notes || undefined;
      }
      return { id, patch };
    });
    const out = await store.updateTransactions(updates, `transactions: bulk edit (${updates.length})`);
    return c.json({ updated: out.length });
  });

  /** Every tag in use, the most used first: for choosing one already used rather than a near copy. */
  app.get('/transactions/tags', (c) => {
    const counts = new Map<string, { tag: string; count: number }>();
    for (const t of store.transactions()) {
      for (const tag of t.tags ?? []) {
        const k = tag.toLowerCase();
        const e = counts.get(k) ?? counts.set(k, { tag, count: 0 }).get(k)!;
        e.count++;
      }
    }
    return c.json({ tags: [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)) });
  });

  app.delete('/transactions/:id', async (c) => {
    const n = await store.deleteTransactions([c.req.param('id')], `transaction: delete ${c.req.param('id')}`);
    if (!n) throw new StoreError('Unknown transaction', 404);
    return c.json({ ok: true });
  });

  /** Other transactions that look like this one (same payee or simplified description). */
  app.get('/transactions/:id/similar', (c) => {
    const t = store.transaction(c.req.param('id'));
    if (!t) throw new StoreError('Unknown transaction', 404);
    const key = descriptionKey(t.description);
    const payee = t.payee?.toLowerCase();
    // Its neighbours on its own side: a company's row is never like one of yours, nor yours like one of its.
    const similar = store.transactionsBeside(t.accountId).filter((x) => x.id !== t.id && ((payee && x.payee?.toLowerCase() === payee) || descriptionKey(x.description) === key));
    return c.json({
      count: similar.length,
      differentCategory: similar.filter((x) => x.category !== t.category && x.categorisedBy !== 'user').length,
      ids: similar.map((x) => x.id),
      suggestedMatch: t.payee ?? cleanPayee(t.description),
    });
  });

  // ─── Categories, rules, goals ────────────────────────────────────────────────────────────────

  app.get('/categories', (c) => c.json(store.categories));

  /** What would be left naming a category were it gone from `list`, in words: payments and split lines, categories in it, budgets, rules, agreements and money set aside. */
  const categoryUses = (id: string, list: readonly Category[]): string[] => {
    const payments = store.transactions().filter((t) => t.category === id || t.splits?.some((l) => l.category === id)).length;
    return [
      ...(payments ? [`${payments} payment${payments === 1 ? '' : 's'}`] : []),
      ...list.filter((x) => x.parent === id).map((x) => `the category “${x.name}”`),
      ...(store.budgets.some((b) => b.category === id) ? ['a budget'] : []),
      ...store.rules.filter((r) => r.set.category === id).map((r) => `the rule “${r.name ?? r.match.value}”`),
      ...store.agreements.filter((a) => a.category === id).map((a) => `the agreement “${a.name}”`),
      ...(store.earmarks?.pots.some((p) => p.rules.some((r) => r.category === id)) ? ['money set aside'] : []),
    ];
  };

  app.put('/categories', async (c) => {
    const list = await readJson(c, z.array(CategorySchema));
    const ids = new Set(list.map((x) => x.id));
    for (const sys of SYSTEM_CATEGORY_IDS) if (store.categories.some((x) => x.id === sys) && !ids.has(sys)) throw new StoreError(`"${sys}" is a system category and cannot be removed`, 409);
    // The list is replaced whole, so one from a page opened before a category was added leaves it out.
    for (const gone of store.categories.filter((x) => !ids.has(x.id))) {
      const naming = categoryUses(gone.id, list);
      if (naming.length) throw new StoreError(`“${gone.name}” is not in this list, but ${naming.join(', ')} ${naming.length === 1 ? 'uses' : 'use'} it. Nothing was saved: if your categories changed since you opened the page, reload it and make your change again.`, 409);
    }
    await store.setCategories(list);
    return c.json(store.categories);
  });

  app.get('/rules', (c) => c.json(store.rules));

  const RuleBody = RuleSchema.omit({ id: true, createdAt: true, updatedAt: true }).extend({ apply: z.boolean().optional() });

  // Without the defaults a new rule takes: left out, each stays as it is.
  const RulePatch = RuleBody.partial().extend({ enabled: z.boolean().optional(), priority: z.number().int().optional() });

  app.post('/rules', async (c) => {
    const body = await readJson(c, RuleBody);
    const { apply, ...rest } = body;
    const stamp = nowISO();
    const rule: Rule = { ...rest, id: ruleId(), createdAt: stamp, updatedAt: stamp };
    await store.setRules([...store.rules, rule], `rule: add ${rule.name ?? rule.match.value}`);
    const result = apply ? await applyRule(store, rule.id) : null;
    return c.json({ rule, result }, 201);
  });

  app.patch('/rules/:id', async (c) => {
    const existing = store.rules.find((r) => r.id === c.req.param('id'));
    if (!existing) throw new StoreError('Unknown rule', 404);
    const body = await readJson(c, RulePatch);
    const { apply, ...rest } = body;
    const next: Rule = RuleSchema.parse({ ...existing, ...rest, updatedAt: nowISO() });
    await store.setRules(
      store.rules.map((r) => (r.id === next.id ? next : r)),
      `rule: edit ${next.name ?? next.match.value}`,
    );
    // A rule changed (its words, its category, switched off or on) re-categorises what it catches
    // and what it categorised before, unless asked not to.
    const result = apply !== false ? await applyRule(store, next.id) : null;
    return c.json({ rule: next, result });
  });

  app.delete('/rules/:id', async (c) => {
    const existing = store.rules.find((r) => r.id === c.req.param('id'));
    if (!existing) throw new StoreError('Unknown rule', 404);
    await store.setRules(
      store.rules.filter((r) => r.id !== existing.id),
      `rule: delete ${existing.name ?? existing.match.value}`,
    );
    // What it categorised goes back to what the app makes of it without it (yours stays yours).
    const result = await applyRule(store, existing.id, { label: `${existing.name ?? existing.match.value} (deleted)` });
    return c.json({ ok: true, result });
  });

  /**
   * How many transactions a (draft) rule would match, and what making it would move: the payments in
   * another category now, by that category. Not yours, not linked transfers, and not one another rule
   * of yours categorised (it comes first).
   */
  app.post('/rules/preview', async (c) => {
    const body = await readJson(c, RuleBody);
    const stamp = nowISO();
    const { apply: _a, ...rest } = body;
    const rule: Rule = { ...rest, id: 'rule_preview', createdAt: stamp, updatedAt: stamp };
    const hits = store.transactions().filter((t) => ruleCatches(rule, t));
    const moved = new Map<string, { count: number; minor: number }>();
    for (const t of hits) {
      if (t.categorisedBy === 'user' || t.categorisedBy === 'rule' || t.transferGroup || t.category === rule.set.category) continue;
      const m = moved.get(t.category ?? '') ?? moved.set(t.category ?? '', { count: 0, minor: 0 }).get(t.category ?? '')!;
      m.count++;
      m.minor += rowGbp(store, t);
    }
    const moves = [...moved].map(([category, m]) => ({ ...(category ? { category } : {}), count: m.count, amount: fromMinor(m.minor) })).sort((a, b) => b.count - a.count);
    return c.json({ count: hits.length, sample: hits.slice(-8).reverse(), moves });
  });

  /**
   * Re-apply categorisation, with your choices on its preview (`reapply`): the categories you gave
   * payments, those you left as they are, and rules to make. With no body, everything as previewed.
   */
  app.post('/enrich', async (c) => {
    const text = await c.req.text();
    let choices: z.infer<typeof ReapplyBody> = {};
    if (text.trim()) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new StoreError('Request body must be JSON', 400);
      }
      const parsed = ReapplyBody.safeParse(raw);
      if (!parsed.success) throw new StoreError(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), 400);
      choices = parsed.data;
    }
    return c.json(await reapply(store, choices));
  });

  /**
   * What re-applying categorisation would change, grouped by from and to category and what gives it,
   * then by payee, with every payment, and each that would only gain a tag: nothing is written
   * (`enrich`, dry run).
   */
  app.post('/enrich/preview', async (c) => {
    const result = await enrich(store, { dryRun: true, detail: true });
    // Your rows only: a company's rows are worked out by re-applying too, but they take no category
    // of yours, so nothing of theirs is offered here to decide, skip or make a rule from.
    const yours = new Set(store.accounts.map((a) => a.id));
    result.changes = (result.changes ?? []).filter((ch) => yours.has(ch.accountId));
    const groups = new Map<string, { group: EnrichGroup; byPayee: Map<string, Transaction[]> }>();
    let payeesTidied = 0;
    const named = new Set(result.accountPayees ?? []);
    const accountPayees: EnrichPreview['accountPayees'] = [];
    const tagged: EnrichPreview['tagged'] = [];
    const tagsOf = new Map<string, string[]>();
    for (const ch of result.changes ?? []) {
      if (ch.tags) tagsOf.set(ch.id, ch.tags);
      const t = store.transaction(ch.id);
      if (!t) continue;
      if (!ch.category) {
        if (ch.tags) tagged.push({ id: ch.id, accountId: ch.accountId, date: ch.date, amount: ch.amount, currency: t.currency, description: ch.description, tags: ch.tags });
        if (ch.payee && named.has(ch.id) && ch.payee.to) accountPayees.push({ id: ch.id, accountId: ch.accountId, date: ch.date, amount: ch.amount, currency: t.currency, description: ch.description, from: ch.payee.from, to: ch.payee.to });
        else if (ch.payee) payeesTidied++;
        continue;
      }
      const key = `${ch.category.from ?? ''}|${ch.category.to ?? ''}|${ch.category.by ?? ''}`;
      const e = groups.get(key) ?? groups.set(key, { group: { from: ch.category.from, to: ch.category.to, by: ch.category.by, count: 0, amount: 0, payees: [] }, byPayee: new Map() }).get(key)!;
      e.group.count++;
      e.group.amount = fromMinor(toMinor(e.group.amount) + Math.abs(rowGbp(store, ch)));
      const payee = ch.payee?.to ?? t.payee ?? ch.description;
      (e.byPayee.get(payee) ?? e.byPayee.set(payee, []).get(payee)!).push(t);
    }
    const newestFirst = (a: Transaction, b: Transaction) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id);
    const body: EnrichPreview = {
      recategorised: result.recategorised,
      transfersLinked: result.transfersLinked,
      payeesTidied,
      accountPayees: accountPayees.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
      tagged: tagged.sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)),
      groups: [...groups.values()]
        .map(({ group, byPayee }) => ({
          ...group,
          payees: [...byPayee.entries()]
            .map(([payee, rows]) => {
              rows.sort(newestFirst);
              const ways = new Set(rows.map((t): 'in' | 'out' => (t.amount >= 0 ? 'in' : 'out')));
              const match = payeeRuleMatch(payee, rows, ways.size === 1 ? [...ways][0] : undefined);
              return {
                payee,
                count: rows.length,
                amount: fromMinor(rows.reduce((s, t) => s + Math.abs(rowGbp(store, t)), 0)),
                rows: rows.map((t) => ({ id: t.id, accountId: t.accountId, date: t.date, amount: t.amount, currency: t.currency, description: t.description, ...(tagsOf.has(t.id) ? { tags: tagsOf.get(t.id)! } : {}) })),
                ...(match ? { match } : {}),
              };
            })
            .sort((a, b) => b.amount - a.amount || a.payee.localeCompare(b.payee)),
        }))
        .sort((a, b) => b.amount - a.amount),
    };
    return c.json(body);
  });

  // ─── To categorise: people, rules from your decisions, what's left (docs/FORMULAS.md §10) ─────

  app.get('/categorise/queue', (c) => {
    const from = queryDate(c.req.query('from'));
    return c.json(categoriseQueue(store, { from }));
  });

  /**
   * Your decisions from the To categorise page, in one go: each payment's category (yours from now
   * on), the person they're with when you saved one, and a rule when you asked for one ("always"),
   * applied to the rows it matches.
   */
  app.post('/categorise/decisions', async (c) => {
    const body = await readJson(c, DecisionsBody);
    const cats = new CategoryIndex(store.categories);
    for (const d of body.decisions) {
      if (!cats.get(d.category)) throw new StoreError(`Unknown category "${d.category}".`);
      const t = store.transaction(d.id);
      if (!t) throw new StoreError(`Unknown transaction ${d.id}`, 404);
      refuseCompanyCategory(t.accountId);
    }
    if (body.rule && !cats.get(body.rule.category)) throw new StoreError(`Unknown category "${body.rule.category}".`);
    const person = body.person ? await savePerson(body.person) : undefined;
    const updated = body.decisions.length
      ? await store.updateTransactions(
          body.decisions.map((d) => ({
            id: d.id,
            patch: { category: d.category, categorisedBy: 'user' as const, ruleId: undefined, ...(stopsNaming(store.transaction(d.id)!, d.category, cats) ? { counterpartyAccountId: undefined } : {}) },
          })),
          `categorise: ${body.decisions.length} decided${person ? ` (${person.name})` : ''}`,
        )
      : [];
    let rule: Rule | undefined;
    let ruleApplied: { recategorised: number } | undefined;
    if (body.rule) {
      const stamp = nowISO();
      rule = { id: ruleId(), name: body.rule.name ?? `${body.rule.match.value} → ${cats.name(body.rule.category)}`, enabled: true, priority: 100, match: body.rule.match, set: { category: body.rule.category }, createdAt: stamp, updatedAt: stamp };
      await store.setRules([...store.rules, rule], `rule: add ${rule.name}`);
      ruleApplied = await applyRule(store, rule.id);
    }
    return c.json({ updated: updated.length, ...(person ? { person } : {}), ...(rule ? { rule, ruleApplied } : {}) });
  });

  /** Add someone, or change them: the names their payments carry are added to theirs. */
  async function savePerson(input: z.infer<typeof PersonBody>): Promise<Person> {
    const stamp = nowISO();
    const existing = input.id ? store.people.find((p) => p.id === input.id) : undefined;
    if (input.id && !existing) throw new StoreError(`Unknown person ${input.id}`, 404);
    const names = [...new Set([...(existing?.names ?? []), ...input.names].map((n) => n.trim()).filter((n) => n && n !== input.name))].slice(0, 30);
    const usually = input.usually ?? existing?.usually ?? {};
    const relation = input.relation === null ? undefined : (input.relation ?? existing?.relation);
    const person: Person = PersonSchema.parse({
      id: existing?.id ?? slugify(input.name, store.people.map((p) => p.id)),
      name: input.name,
      names,
      ...(relation ? { relation } : {}),
      usually,
      createdAt: existing?.createdAt ?? stamp,
      updatedAt: stamp,
    });
    // A name is one person's: saving it here takes it from anyone else who had it.
    const taken = new Set([person.name, ...person.names].map((n) => n.toLowerCase()));
    const others = store.people
      .filter((p) => p.id !== person.id)
      .map((p) => ({ ...p, names: p.names.filter((n) => !taken.has(n.toLowerCase())) }));
    await store.setPeople([...others, person].sort((a, b) => a.name.localeCompare(b.name)), `people: ${existing ? 'edit' : 'add'} ${person.name}`);
    return person;
  }

  app.get('/people', (c) => c.json(store.people));

  app.put('/people/:id', async (c) => {
    const body = await readJson(c, PersonBody.omit({ id: true }));
    if (!store.people.some((p) => p.id === c.req.param('id'))) throw new StoreError('Unknown person', 404);
    return c.json(await savePerson({ ...body, id: c.req.param('id') }));
  });

  /** Forget someone: their payments keep the categories you gave them. */
  app.delete('/people/:id', async (c) => {
    const person = store.people.find((p) => p.id === c.req.param('id'));
    if (!person) throw new StoreError('Unknown person', 404);
    await store.setPeople(
      store.people.filter((p) => p.id !== person.id),
      `people: remove ${person.name}`,
    );
    return c.json({ ok: true });
  });

  app.post('/categorise/preview', async (c) => {
    const body = await readJson(c, z.object({ accountId: SlugSchema, description: z.string(), amount: MoneySchema, date: ISODateSchema.optional() }));
    const categoriser = categoriserFor(store);
    return c.json(categoriser.categorise(body));
  });

  // Budgets: yours to set; the list is replaced whole (docs/FORMULAS.md §15).
  app.put('/budgets', async (c) => {
    const list = await readJson(c, z.array(BudgetSchema.omit({ createdAt: true, updatedAt: true }).extend({ createdAt: z.string().optional() })));
    const cats = new CategoryIndex(store.categories);
    const seen = new Set<string>();
    for (const b of list) {
      const key = b.category ?? '*';
      if (seen.has(key)) throw new StoreError(`${b.category ? cats.name(b.category) : 'All spending'} has two budgets.`);
      seen.add(key);
      if (b.category && cats.kindOf(b.category) !== 'expense') throw new StoreError(`"${b.category}" is not a spending category.`);
    }
    const stamp = nowISO();
    const before = new Map(store.budgets.map((b) => [b.category ?? '*', b]));
    await store.setBudgets(
      list.map((b) => {
        const prev = before.get(b.category ?? '*');
        const same = prev && prev.monthly === b.monthly && prev.notes === b.notes;
        return { ...b, createdAt: prev?.createdAt ?? b.createdAt ?? stamp, updatedAt: same ? prev.updatedAt : stamp };
      }),
    );
    return c.json(store.budgets);
  });

  app.get('/goals', (c) => c.json(store.goals));
  app.put('/goals', async (c) => {
    const list = await readJson(c, z.array(GoalSchema.omit({ createdAt: true, updatedAt: true }).extend({ createdAt: z.string().optional() })));
    const ids = new Set<string>();
    for (const g of list) {
      if (ids.has(g.id)) throw new StoreError(`Two goals are called "${g.id}".`);
      ids.add(g.id);
      if ((g.kind ?? 'savings') === 'emergency-fund' ? !g.months : g.targetAmount === undefined) throw new StoreError(g.kind === 'emergency-fund' ? `${g.name}: how many months of spending?` : `${g.name}: how much is the goal?`);
    }
    const stamp = nowISO();
    const before = new Map(store.goals.map((g) => [g.id, g]));
    // The store checks the accounts they name, as it writes them.
    await store.setGoals(list.map((g) => ({ ...g, createdAt: before.get(g.id)?.createdAt ?? g.createdAt ?? stamp, updatedAt: stamp })));
    return c.json(store.goals);
  });

  // ─── Capture list: your ticks and skips (items are written through records.ts) ─────────────────

  app.patch('/capture/:id', async (c) => {
    const body = await readJson(c, z.object({ skipped: z.boolean() }));
    const item = store.capture.find((x) => x.id === c.req.param('id'));
    if (!item) throw new StoreError('No such item on the capture list.', 404);
    const { skippedAt: _s, ...rest } = item;
    const next = { ...rest, ...(body.skipped ? { skippedAt: nowISO() } : {}), updatedAt: nowISO() };
    await store.setCapture(store.capture.map((x) => (x.id === item.id ? next : x)), `capture list: ${body.skipped ? 'skip' : 'restore'} ${item.title}`);
    return c.json({ ok: true });
  });

  app.patch('/capture/:id/asks/:askId', async (c) => {
    const body = await readJson(c, z.object({ done: z.boolean() }));
    const item = store.capture.find((x) => x.id === c.req.param('id'));
    const ask = item?.asks.find((a) => a.id === c.req.param('askId'));
    if (!item || !ask) throw new StoreError('No such item on the capture list.', 404);
    const asks = item.asks.map((a) => {
      if (a.id !== ask.id) return a;
      const { doneAt: _d, ...rest } = a;
      return body.done ? { ...rest, doneAt: nowISO() } : rest;
    });
    await store.setCapture(store.capture.map((x) => (x.id === item.id ? { ...item, asks, updatedAt: nowISO() } : x)), `capture list: ${body.done ? 'tick' : 'untick'} ${item.title}: ${ask.what}`);
    return c.json({ ok: true });
  });

  // ─── Figures ─────────────────────────────────────────────────────────────────────────────────

  app.get('/figures', (c) => {
    const ty = c.req.query('taxYear');
    return c.json(ty ? store.figures.filter((f) => f.taxYear === ty) : store.figures);
  });

  /** Settings → Tax documents: a tax year's figures by job, each value with its sources. */
  app.get('/tax-documents', (c) => c.json(taxDocuments(store, reportYear(c.req.query('taxYear')))));

  app.post('/figures', async (c) => {
    const body = await readJson(c, FigureBody);
    const stamp = nowISO();
    const fig: Figure = {
      id: figureId(body.kind, body.amount, body.taxYear ?? body.periodEnd ?? '', body.payer ?? '', body.label, stamp),
      currency: 'GBP',
      source: {},
      createdAt: stamp,
      ...body,
    };
    await store.addFigures([fig], `figure: ${body.label}`);
    return c.json(fig, 201);
  });

  app.patch('/figures/:id', async (c) => {
    const body = await readJson(c, FigureBody.partial());
    return c.json(await store.updateFigure(c.req.param('id'), body, 'figure: edit'));
  });

  /**
   * The payroll that pays a timesheet's work: set on every earned-pay figure of that timesheet (its
   * payer, and role when given). `paidBy: null` takes the timesheet's own name again.
   */
  app.post('/earned/link', async (c) => {
    const body = await readJson(c, z.object({ payer: z.string().max(200), role: z.string().max(120).optional(), paidBy: z.string().min(1).max(200).nullable() }));
    const targets = store.figures.filter((f) => f.kind === 'earned_pay' && payerKey(f.payer) === payerKey(body.payer) && (body.role === undefined || payerKey(f.work?.role) === payerKey(body.role)));
    if (!targets.length) throw new StoreError('No earned pay from that timesheet', 404);
    for (const f of targets) {
      const { paidBy: _old, ...rest } = f;
      const payroll = body.paidBy ?? f.payer;
      // Under the job of the payroll that pays it, when there is one.
      const job = payroll ? matchEmployment(store.employments, { employer: payroll })?.employment : undefined;
      const { employmentId: _job, ...unplaced } = body.paidBy && body.paidBy !== f.payer ? { ...rest, paidBy: body.paidBy } : rest;
      const next = job ? { ...unplaced, employmentId: job.id } : unplaced;
      await store.replaceFigure(next, `earned pay: paid through ${body.paidBy ?? body.payer}`);
    }
    return c.json({ updated: targets.length });
  });

  app.delete('/figures/:id', async (c) => {
    await store.deleteFigure(c.req.param('id'), 'figure: delete');
    return c.json({ ok: true });
  });

  // ─── Jobs (employments.json) and HMRC's records ──────────────────────────────────────────────

  app.get('/employments', (c) => c.json(store.employments));

  /** Change a job: what you set wins over what documents taught it. `null` clears a field. */
  app.put('/employments/:id', async (c) => {
    const job = store.employment(c.req.param('id'));
    if (!job) throw new StoreError('No such job', 404);
    const body = await readJson(
      c,
      z.object({
        employer: z.string().trim().min(1).max(200).optional(),
        aliases: z.array(z.string().trim().min(1).max(200)).max(30).optional(),
        payeReference: z.string().nullable().optional(),
        payrollNumbers: z.array(z.string().regex(/^[A-Za-z0-9]{1,20}$/)).max(10).optional(),
        startedOn: ISODateSchema.nullable().optional(),
        endedOn: ISODateSchema.nullable().optional(),
        pensionAccountId: SlugSchema.nullable().optional(),
        payLagMonths: z.number().int().min(0).max(3).nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      }),
    );
    const ref = body.payeReference === undefined ? undefined : body.payeReference === null ? null : payeReference(body.payeReference);
    if (body.payeReference && !ref) throw new StoreError('A PAYE reference is a three-digit office number and a reference, like 123/AB45678', 400);
    const next: Record<string, unknown> = { ...job, updatedAt: nowISO() };
    for (const [k, v] of Object.entries({ ...body, ...(ref !== undefined ? { payeReference: ref } : {}) })) {
      if (v === undefined) continue;
      if (v === null) delete next[k];
      else next[k] = v;
    }
    const parsed = EmploymentSchema.parse(next);
    // The store checks that its pension account, when it is another, is there.
    await store.upsertEmployment(parsed, `job: ${parsed.employer}`);
    // A payroll number you added: the pay already recorded with it, uncategorised, is salary.
    const added = parsed.payrollNumbers.filter((n) => !job.payrollNumbers.includes(n));
    if (added.length) await salaryByPayroll(store, added, `job: ${parsed.employer} (pay with its payroll number is salary)`);
    return c.json(parsed);
  });

  /** Say a pay period's pay is owed to you (it will be paid), or take that back. */
  app.post('/employments/:id/owed', async (c) => {
    const job = store.employment(c.req.param('id'));
    if (!job) throw new StoreError('No such job', 404);
    const body = await readJson(c, z.object({ periodEnd: ISODateSchema, note: z.string().trim().max(500).optional() }));
    const owed = [...job.owed.filter((o) => o.periodEnd !== body.periodEnd), { periodEnd: body.periodEnd, markedAt: nowISO(), ...(body.note ? { note: body.note } : {}) }].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
    await store.upsertEmployment(EmploymentSchema.parse({ ...job, owed, updatedAt: nowISO() }), `job: ${job.employer} pay for ${body.periodEnd} owed`);
    return c.json({ ok: true });
  });
  app.delete('/employments/:id/owed/:periodEnd', async (c) => {
    const job = store.employment(c.req.param('id'));
    if (!job) throw new StoreError('No such job', 404);
    const periodEnd = c.req.param('periodEnd');
    await store.upsertEmployment(EmploymentSchema.parse({ ...job, owed: job.owed.filter((o) => o.periodEnd !== periodEnd), updatedAt: nowISO() }), `job: ${job.employer} pay for ${periodEnd} not owed`);
    return c.json({ ok: true });
  });

  app.get('/hmrc', (c) => c.json(store.hmrc));

  // ─── Companies you hold shares in (companies.json) ───────────────────────────────────────────

  app.get('/companies', (c) => c.json(companiesView(store, ctx.analytics.engine)));

  /** An account's terms as its documents give them: the latest, how they changed, what ends soon. */
  app.get('/accounts/:id/terms', (c) => {
    if (!store.account(c.req.param('id'))) throw new StoreError('No such account', 404);
    return c.json(termsView(store, c.req.param('id')));
  });

  /** A pension account's arrangements with your employers, checked against what arrived. */
  app.get('/accounts/:id/arrangements', (c) => {
    if (!store.account(c.req.param('id'))) throw new StoreError('No such account', 404);
    return c.json(arrangementsInto(store, c.req.param('id')));
  });

  /** Change a company: what you set wins. Its valuations are its account's balances. */
  app.put('/companies/:id', async (c) => {
    const company = store.company(c.req.param('id'));
    if (!company) throw new StoreError('No such company', 404);
    const body = await readJson(
      c,
      CompanySchema.pick({ name: true, number: true, holdings: true, employmentId: true, notes: true })
        .partial()
        .extend({
          // Without the default a new company takes: left out, they stay as they are.
          holdings: CompanySchema.shape.holdings.removeDefault().optional(),
          // The account of yours that carries your shares in it; null takes the link away.
          accountId: SlugSchema.nullable().optional(),
          // Your director's loan account with it (a `director_loan` account of yours); null takes the link away.
          directorLoanAccountId: SlugSchema.nullable().optional(),
        }),
    );
    if (body.employmentId && !store.employment(body.employmentId)) throw new StoreError('No such job', 400);
    let next!: Company;
    // The store checks the links: accounts of yours, a director's loan, the only company naming it.
    await store.updateCompany(
      company.id,
      (current) => {
        const merged = { ...(current ?? company), ...applyNulls(body), updatedAt: nowISO() } as Record<string, unknown>;
        for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
        next = CompanySchema.parse(merged);
        return next;
      },
      `company: ${body.name ?? company.name}`,
    );
    return c.json(companyView(store, next, ctx.analytics.engine));
  });

  /**
   * Add your director's loan account with a company and link it, in one request: a `director_loan`
   * account of yours, in your estate, with the balance you give (the figure in its last filed
   * accounts, say) as its first anchor. If linking fails, the account is taken away again.
   */
  app.post('/companies/:id/director-loan', async (c) => {
    const company = store.company(c.req.param('id'));
    if (!company) throw new StoreError('No such company', 404);
    if (company.directorLoanAccountId && store.account(company.directorLoanAccountId)) throw new StoreError(`${company.name} has a director’s loan account already.`, 409);
    const body = await readJson(c, z.object({ name: z.string().trim().min(1).max(120).optional(), balance: MoneySchema.optional(), balanceDate: ISODateSchema.optional(), note: z.string().max(500).optional() }));
    if (body.balanceDate && body.balance === undefined) throw new StoreError('A balance’s date needs its balance.');
    if (body.balanceDate && body.balanceDate > today()) throw new StoreError('The balance’s date is in the future.');
    const name = body.name ?? `Director’s loan: ${company.name}`;
    const stamp = nowISO();
    const details: Omit<Account, 'id'> = { name, type: 'director_loan', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: ACCOUNT_TYPE_META.director_loan.defaultInNetWorth, createdAt: stamp, updatedAt: stamp };
    // Kept as it is until its balance is recorded.
    const hold = new Set<string>();
    try {
      const account = await store.addAccount((taken) => ({ id: slugify(`${company.id} directors loan`, taken), ...details }), `account: add ${name}`, { hold });
      try {
        await store.updateCompany(
          company.id,
          (current) => {
            if (!current) throw new StoreError('No such company', 404);
            if (current.directorLoanAccountId && store.account(current.directorLoanAccountId)) throw new StoreError(`${current.name} has a director’s loan account already.`, 409);
            return CompanySchema.parse({ ...current, directorLoanAccountId: account.id, updatedAt: stamp });
          },
          `company: ${company.name} director’s loan account`,
        );
      } catch (err) {
        store.releaseAccounts(hold);
        await store.deleteAccount(account.id);
        throw err;
      }
      if (body.balance !== undefined) {
        const date = body.balanceDate ?? today();
        await store.addBalances(
          [{ id: balanceId(account.id, date, body.balance, 'manual', stamp), accountId: account.id, date, balance: body.balance, currency: 'GBP', kind: 'manual', dateSource: 'manual', source: {}, createdAt: stamp, ...(body.note ? { note: body.note } : {}), ...(date === stamp.slice(0, 10) ? { at: stamp } : {}) }],
          `balance: ${name} ${date}`,
        );
      }
      return c.json({ account, company: companyView(store, store.company(company.id)!, ctx.analytics.engine) }, 201);
    } finally {
      store.releaseAccounts(hold);
    }
  });

  /**
   * Move your director's loan account to another company (one added to the wrong company): the first
   * stops naming it and the other names it, in one write; its balances go with it. Its name follows when
   * it is still the name it was given when added (`Director’s loan: <company>`); a name of yours stays.
   */
  app.post('/companies/:id/director-loan/move', async (c) => {
    const { to } = await readJson(c, z.object({ to: SlugSchema }));
    const moved = await store.moveDirectorLoan(c.req.param('id'), to);
    return c.json({ account: store.account(moved.accountId)!, renamed: moved.renamed, from: companyView(store, store.company(moved.from.id)!, ctx.analytics.engine), to: companyView(store, store.company(moved.to.id)!, ctx.analytics.engine) });
  });
  // ─── Agreements to pay (agreements.json) ─────────────────────────────────────────────────────

  app.get('/agreements', (c) => c.json(agreementsView(store)));

  /**
   * Change an agreement: what you set wins. `accountId: null` lets go of the account its payments
   * move through, however long ago it ended. A new category or names apply to its payments as they
   * come, and to those recorded when you next re-run categorisation.
   */
  app.put('/agreements/:id', async (c) => {
    const agreement = store.agreement(c.req.param('id'));
    if (!agreement) throw new StoreError('No such agreement', 404);
    const body = await readJson(
      c,
      AgreementSchema.pick({ name: true, counterparty: true, names: true, category: true, until: true, notes: true })
        .partial()
        // Without the default a new agreement takes: left out, they stay as they are.
        .extend({ names: AgreementSchema.shape.names.removeDefault().optional(), accountId: z.null().optional() }),
    );
    if (body.category) {
      const cat = new CategoryIndex(store.categories).get(body.category);
      if (!cat || cat.kind !== 'expense') throw new StoreError('Choose a spending category', 400);
    }
    const next = AgreementSchema.parse({ ...agreement, ...applyNulls(body), updatedAt: nowISO() });
    if (next.until && next.until < next.from) throw new StoreError('It would end before it starts', 400);
    await store.upsertAgreement(next, `agreement: ${next.name}`);
    return c.json(agreementView(store, next));
  });

  // ─── Coverage you confirmed (coverage.json) ──────────────────────────────────────────────────

  // Nothing is missing from these stretches: each counts as covered (docs/FORMULAS.md §3), with what
  // its balances showed when you said so. Only you: no token reaches these routes.
  app.post('/coverage/confirmations', async (c) => {
    const body = await readJson(c, z.object({ stretches: z.array(CoverageConfirmationSchema.pick({ accountId: true, from: true, to: true, note: true })).min(1).max(200) }));
    const now = today();
    const added: CoverageConfirmation[] = [];
    for (const s of body.stretches) {
      const account = store.account(s.accountId);
      if (!account) throw new StoreError(`No account "${s.accountId}"`, 404);
      if (s.from > s.to) throw new StoreError(`${account.name}: ${s.from} is after ${s.to}`, 400);
      if (s.to > now) throw new StoreError(`${account.name}: ${s.to} is in the future`, 400);
      const same = (x: { accountId: string; from: string; to: string }) => x.accountId === s.accountId && x.from === s.from && x.to === s.to;
      if (store.coverageConfirmationsOf(s.accountId).some(same) || added.some(same)) continue;
      // Why nothing is missing, in your words: the tax pages show it beside days no balances show.
      const note = s.note?.trim();
      added.push(CoverageConfirmationSchema.parse({ id: `cov_${randomHex(6)}`, accountId: s.accountId, from: s.from, to: s.to, ...(note ? { note } : {}), evidence: ctx.analytics.engineFor(s.accountId).evidence(s.accountId, s.from, s.to), confirmedAt: nowISO() }));
    }
    if (added.length) {
      const one = added.length === 1 ? `${store.account(added[0]!.accountId)!.name}, ${added[0]!.from} to ${added[0]!.to}` : `${added.length} stretches`;
      await store.addCoverageConfirmations(added, `coverage: nothing missing from ${one}`);
    }
    return c.json({ added });
  });
  app.delete('/coverage/confirmations/:id', async (c) => {
    const id = c.req.param('id');
    const gone = store.coverageConfirmation(id);
    if (!gone) throw new StoreError('No such confirmation', 404);
    await store.removeCoverageConfirmation(id, `coverage: withdrew ${store.account(gone.accountId)?.name ?? gone.accountId}, ${gone.from} to ${gone.to}`);
    return c.json({ ok: true });
  });

  app.get('/payslips', (c) => {
    const ty = c.req.query('taxYear');
    return c.json(ty ? store.payslips.filter((p) => p.taxYear === ty) : store.payslips);
  });

  // ─── Profile, settings, CSV profiles ─────────────────────────────────────────────────────────

  app.get('/profile', (c) => c.json(store.profile));
  app.put('/profile', async (c) => {
    // Where each return stands is set on its own route below, so a page opened before it was changed
    // does not put back what it was.
    const { selfAssessment: _asOpened, ...details } = await readJson(c, ProfileSchema);
    const { selfAssessment } = store.profile;
    await store.setProfile({ ...details, ...(selfAssessment ? { selfAssessment } : {}) });
    return c.json(store.profile);
  });

  // Where a tax year's Self Assessment stands, and whether you send a return every year: set on Tax →
  // Self Assessment prep, it quiets that year's alerts (FORMULAS.md §11). Your session only: no token may.
  app.put('/self-assessment/status', async (c) => {
    const body = await readJson(
      c,
      z.object({
        taxYear: z.string().refine((y) => parseTaxYear(y)?.label === y, 'A tax year such as 2025/26'),
        status: z.enum(SA_STATUSES).nullable().optional(),
        note: z.string().max(300).optional(),
        sendsReturns: z.boolean().optional(),
      }),
    );
    const current = store.profile.selfAssessment ?? {};
    const years = { ...(current.years ?? {}) };
    if (body.status === null) delete years[body.taxYear];
    else if (body.status) years[body.taxYear] = { status: body.status, updatedAt: nowISO(), ...(body.note?.trim() ? { note: body.note.trim() } : {}) };
    const next = { ...current, ...(body.sendsReturns !== undefined ? { sendsReturns: body.sendsReturns } : {}), years };
    await store.setProfile({ ...store.profile, selfAssessment: next });
    return c.json(store.profile.selfAssessment ?? {});
  });

  // Your answer or figure for one box or question on a tax year's return (Tax → Self Assessment;
  // FORMULAS.md §20): a value (null for a nil you confirm), or `clear` to go back to the records. Only
  // keys the year's return has, each with a value of its kind. Your session only: no token may.
  app.put('/self-assessment/entry', async (c) => {
    const body = await readJson(
      c,
      z.object({
        taxYear: z.string().refine((y) => parseTaxYear(y)?.label === y, 'A tax year such as 2025/26'),
        key: z.string().min(1).max(120),
        value: z.union([z.number(), z.string().max(300), z.boolean(), z.null()]).optional(),
        note: z.string().max(300).optional(),
        clear: z.boolean().optional(),
      }),
    );
    const view = taxReturn(store, body.taxYear);
    // What was left in losses at a year's end can be said for one with no forms here, or no Capital Gains page: later years go by it.
    const lossesLeft = body.key === 'SA108:47';
    if (!view && !lossesLeft) throw new StoreError(`There are no forms for ${body.taxYear} here.`, 400);
    const boxes = view?.pages.flatMap((p) => p.boxes) ?? [];
    const target = boxes.find((b) => b.key === body.key);
    const question = view?.questions.find((q) => q.key === body.key);
    if (!body.clear) {
      if (body.value === undefined) throw new StoreError('Give a value, or clear the entry.', 400);
      if (question) {
        const ok = question.choices ? typeof body.value === 'string' && question.choices.some((ch) => ch.value === body.value) : typeof body.value === 'boolean';
        if (!ok) throw new StoreError(question.choices ? `One of: ${question.choices.map((ch) => ch.value).join(', ')}.` : 'Yes or no.', 400);
      } else if (body.key === 'owed:poa-made') {
        if (typeof body.value !== 'number' || body.value < 0) throw new StoreError('An amount in pounds.', 400);
      } else if (target) {
        if (!target.editable) throw new StoreError('That box comes from your records and the answers above; change those instead.', 400);
        const v = body.value;
        if (v === null && target.nilRefused) throw new StoreError(`Box ${target.box} needs ${target.kind === 'yesno' ? 'a Yes or No' : 'a value'}: the form does not take none.`, 400);
        const year = parseTaxYear(body.taxYear)!;
        if (target.kind === 'date' && typeof v === 'string' && (v < year.start || v > year.end)) throw new StoreError(`A date in the ${body.taxYear} tax year (${year.start} to ${year.end}).`, 400);
        if (target.kind === 'money' && typeof v === 'number' && v < 0 && !takesMinus(body.taxYear, body.key)) throw new StoreError(`Box ${target.box} cannot be negative: the form has no minus sign for it.`, 400);
        const ok =
          v === null ||
          (target.kind === 'money' && typeof v === 'number' && isMoney(v)) ||
          ((target.kind === 'yesno' || target.kind === 'x') && typeof v === 'boolean') ||
          (target.kind === 'number' && typeof v === 'number' && Number.isInteger(v) && v >= 0) ||
          (target.kind === 'percent' && typeof v === 'number' && v >= 0 && v <= 100) ||
          (target.kind === 'date' && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) ||
          (target.kind === 'text' && typeof v === 'string' && v.trim().length > 0);
        if (!ok) throw new StoreError(`Not a value box ${target.box} takes (${target.kind}).`, 400);
      } else if (lossesLeft) {
        if (parseTaxYear(body.taxYear)!.start > today()) throw new StoreError(`${body.taxYear} has not started.`, 400);
        if (body.value !== null && (typeof body.value !== 'number' || !isMoney(body.value) || body.value < 0)) throw new StoreError('An amount in pounds, or none.', 400);
      } else throw new StoreError(`No box or question ${body.key} on the ${body.taxYear} return.`, 400);
    }
    const id = body.taxYear.replace('/', '-');
    const current = store.taxReturn(body.taxYear) ?? { id, taxYear: body.taxYear, entries: {}, updatedAt: nowISO() };
    const entries = { ...current.entries };
    // Yours on this page replaces what you gave on the one its job had before, or clearing it would bring that back.
    for (const key of entryKeysBefore(store, parseTaxYear(body.taxYear)!, body.key)) delete entries[key];
    if (body.clear) delete entries[body.key];
    else entries[body.key] = { value: typeof body.value === 'string' ? body.value.trim() : body.value!, ...(body.note?.trim() ? { note: body.note.trim() } : {}), updatedAt: nowISO() };
    const next = { ...current, entries, updatedAt: nowISO() };
    await store.setReturns([...store.returns.filter((r) => r.taxYear !== body.taxYear), next], `return ${body.taxYear}: ${body.clear ? 'clear' : 'set'} ${body.key}`);
    return c.json({ ok: true });
  });

  app.get('/settings', (c) => c.json(store.settings));
  app.put('/settings', async (c) => {
    const next = await readJson(c, SettingsSchema);
    const prevTasks = store.settings.models.tasks;
    const validateProviderFor = (engineId: string, task: TaskKind, role: string, unchanged: boolean) => {
      if (engineId === 'ocr' || engineId === 'off') return;
      const provider = ctx.models.registry.get(engineId);
      if (!provider) {
        // Allow saving unrelated settings if a previously saved declarative provider was later removed from config.
        if (unchanged) return;
        throw new StoreError(`Unknown model provider "${engineId}" for ${TASKS[task].label.toLowerCase()} (${role}).`, 400);
      }
      if (needsExternalOptIn(provider.meta, task, next.models.tasks[task])) {
        throw new StoreError(`${TASKS[task].label} stays on your own machines unless you allow an outside provider for it (allowExternal): "${provider.meta.label}" cannot be its ${role} provider without that.`, 400);
      }
      if (!providerFitsTask(provider.meta, task, next.models.tasks[task])) {
        throw new StoreError(`Provider "${provider.meta.label}" cannot run ${TASKS[task].label.toLowerCase()} (${role}).`, 400);
      }
    };
    for (const [taskKind, choice] of Object.entries(next.models.tasks)) {
      if (!choice) continue;
      const task = taskKind as TaskKind;
      const prev = prevTasks[task];
      if (choice.engine) validateProviderFor(choice.engine, task, 'primary', prev?.engine === choice.engine);
      if (choice.fallback && typeof choice.fallback === 'object') {
        if (TASKS[task].localOnly) {
          throw new StoreError(`${TASKS[task].label} is local-only and cannot have a fallback provider.`, 400);
        }
        const prevFb = prev?.fallback && typeof prev.fallback === 'object' ? prev.fallback.engine : undefined;
        validateProviderFor(choice.fallback.engine, task, 'fallback', prevFb === choice.fallback.engine);
      }
      const prevOvEngines = new Set((prev?.overrides ?? []).map((o) => o.engine));
      for (const ov of choice.overrides ?? []) {
        validateProviderFor(ov.engine, task, 'institution override', prevOvEngines.has(ov.engine));
      }
    }
    const normalized =
      next.models.allowedDestinations === undefined
        ? { ...next, models: { ...next.models, allowedDestinations: store.settings.models.allowedDestinations ?? [] } }
        : isDemo(ctx)
          ? { ...next, models: { ...next.models, allowedDestinations: realAllowed(next.models.allowedDestinations, destinations()) } }
          : next;
    await store.setSettings(normalized);
    return c.json(settingsShown());
  });

  app.get('/csv-profiles', (c) => c.json(store.csvProfiles));
  app.delete('/csv-profiles/:id', async (c) => {
    await store.setCsvProfiles(
      store.csvProfiles.filter((p) => p.id !== c.req.param('id')),
      'csv profile: delete',
    );
    return c.json({ ok: true });
  });

  app.get('/tax-years', (c) => {
    const dates = [store.transactions()[0]?.date, store.balances()[0]?.date, ...store.figures.map((f) => f.periodEnd ?? f.date)].filter(Boolean) as string[];
    const first = dates.sort()[0] ?? today();
    const years: string[] = [];
    const startYear = Number(first.slice(0, 4)) - (first.slice(5) < '04-06' ? 1 : 0);
    const nowYear = Number(today().slice(0, 4)) - (today().slice(5) < '04-06' ? 1 : 0);
    for (let y = nowYear; y >= Math.min(startYear, nowYear); y--) years.push(`${y}/${String((y + 1) % 100).padStart(2, '0')}`);
    return c.json(years);
  });

  return app;
}
