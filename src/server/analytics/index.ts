// One entry point for all analytics, cached per store version (any data change invalidates).

import { ACCESS_GROUP_LABELS, ACCESS_GROUPS, WRAPPER_GROUP_LABELS, WRAPPER_GROUPS } from '../../shared/accounts';
import type { Alert, SummaryResponse, WorthChangeResponse } from '../../shared/api';
import { addDays, formatDate, formatSpan, minDate, monthKey, today } from '../../shared/dates';
import { formatMoney } from '../../shared/money';
import { daysLeftInTaxYear, oldestOpenTaxYear, saCorrectBy, taxYear, taxYearOf } from '../../shared/uk';
import type { Store } from '../store';
import { allowances, taxFigureAccounts } from './allowances';
import { BalanceEngine } from './balances';
import { companyAccountGroups, companyEngine } from './company-accounts';
import { budgetAlerts, budgets } from './budgets';
import { goalsProgress } from './goals';
import { earmarks } from './earmarks';
import { earnedPay, owedPay, owedPayslips } from './earned';
import { pay } from './pay';
import { cashflow } from './cashflow';
import { AssumptionSet } from '../../shared/assumptions';
import { computeBaseline, standardPeriods } from './baseline';
import { fxBookOf } from './fx';
import { Coverage } from './coverage';
import { accountSummary, estateKnownOn, estateOn, estateSeries, firstDataDate, missingRatesOn } from './estate';
import { dataHealth } from './health';
import { closedHolding, handovers } from './handover';
import { investments } from './investments';
import { liveList, type LiveOverrides } from '../feeds/live';
import { captureList } from './capture';
import { termsAlerts } from './terms';
import { monthlyChecklist } from './monthly';
import { MonthContext } from './month';
import { planningDefaults } from './planning';
import { projections, type ProjectionOptions } from './projections';
import { detectRecurring } from './recurring';
import { selfAssessment, selfAssessmentAlerts } from './selfassessment';
import { monthToDate as monthToDateSpending, spending } from './spending';
import { changePeriods, worthChange } from './worth-change';

/** A cache key part for live readings: each one's account, moment and figures. */
const liveKey = (live: LiveOverrides) =>
  liveList(live)
    .map((l) => `${l.accountId}@${l.at}:${l.value}:${l.contributions ?? ''}`)
    .join('|');

export class Analytics {
  private cache = new Map<string, { version: number; value: unknown }>();

  constructor(private readonly store: Store) {}

  private cached<T>(key: string, fn: () => T): T {
    const hit = this.cache.get(key);
    if (hit && hit.version === this.store.version) return hit.value as T;
    const value = fn();
    this.cache.set(key, { version: this.store.version, value });
    if (this.cache.size > 200) this.cache.clear();
    return value;
  }

  get engine(): BalanceEngine {
    return this.cached('engine', () => new BalanceEngine(this.store));
  }

  /** One company's own accounts' balance engine (company-accounts.ts): never part of `engine`. */
  companyEngine(companyId: string): BalanceEngine {
    return this.cached(`engine:company:${companyId}`, () => companyEngine(this.store, companyId));
  }

  /** The engine an account's own page reads: yours, or its company's. */
  engineFor(accountId: string): BalanceEngine {
    const companyId = this.store.account(accountId)?.companyId;
    return companyId ? this.companyEngine(companyId) : this.engine;
  }

  /** Each company's own accounts, apart from yours (the Accounts page's groups of them). */
  companyAccountGroups() {
    return this.cached(`company-accounts:${today()}`, () => companyAccountGroups(this.store, (id) => this.companyEngine(id)));
  }

  get coverageIndex(): Coverage {
    return this.cached('coverage-index', () => new Coverage(this.store));
  }

  coverage() {
    return this.cached(`coverage:${today()}`, () => this.coverageIndex.summary());
  }

  /** Every account today; `live`, an account's live reading standing for today (feeds/live.ts). */
  accountSummaries(live?: LiveOverrides) {
    return this.cached(`accounts:${today()}:${liveKey(live)}`, () => this.store.accounts.map((a) => accountSummary(this.store, this.engine, a, today(), live)));
  }

  estateSeries(from?: string, to?: string, grouping: 'wrapper' | 'access' = 'wrapper') {
    const end = to ?? today();
    // Never before the first data: an empty stretch would read as an estate of £0.
    const first = firstDataDate(this.store, this.engine);
    const start = from && first && from < first ? first : (from ?? first ?? addDays(end, -365));
    return this.cached(`estate:${start}:${end}:${grouping}`, () => estateSeries(this.store, this.engine, start, end, grouping));
  }

  /** The days there is anything to report on: from the first data to today. */
  get span(): { first: string; last: string } {
    const last = today();
    return this.cached(`span:${last}`, () => ({ first: firstDataDate(this.store, this.engine) ?? last, last }));
  }

  /** Why the total changed over one of the Overview's periods, or since a day (docs/FORMULAS.md §9). */
  worthChange(period: string | { since: string; to: string }, live?: LiveOverrides): WorthChangeResponse {
    const now = today();
    const periods = changePeriods(now);
    const named = typeof period === 'string' ? (periods.find((p) => p.id === period) ?? periods[0]!) : undefined;
    const { since, to } = typeof period === 'string' ? { since: named!.since, to: now } : period;
    // A live reading stands for today alone, as in the headline.
    const standing = to === now ? live : undefined;
    return this.cached(`worth-change:${named?.id ?? ''}:${since}:${to}:${liveKey(standing)}`, () => ({
      period: named ? { id: named.id, label: named.label } : { id: 'custom', label: since === to ? `End of ${formatDate(to)}` : formatSpan(addDays(since, 1), to) },
      periods: periods.map(({ id, label }) => ({ id, label })),
      ...worthChange(this.store, this.engine, since, to, standing),
    }));
  }

  cashflow(from: string, to: string) {
    return this.cached(`cashflow:${from}:${to}`, () => cashflow(this.store, from, to, this.coverageIndex));
  }

  /** What working out a month needs (docs/FORMULAS.md §18), built once per version of the data. */
  get monthContext(): MonthContext {
    return this.cached('month-context', () => new MonthContext(this.store, this.engine, this.coverageIndex));
  }

  /** A month's figures (docs/FORMULAS.md §18). */
  month(month: string) {
    return this.cached(`month:${month}`, () => this.monthContext.summary(month));
  }

  spending(from: string, to: string) {
    return this.cached(`spending:${from}:${to}`, () => spending(this.store, from, to, this.coverageIndex));
  }

  recurring() {
    return this.cached(`recurring:${today()}`, () => detectRecurring(this.store));
  }

  pay(taxYear?: string) {
    return this.cached(`pay:${taxYear ?? ''}:${today()}`, () => pay(this.store, this.coverageIndex, taxYear, today(), this.earned()));
  }

  /** Timesheet work followed to payslips and the bank, and what is owed (FORMULAS §17, "Earned pay"). */
  earned() {
    return this.cached(`earned:${today()}`, () => earnedPay(this.store));
  }

  /** Money set aside inside your everyday accounts (FORMULAS §21); nothing without earmarks.json. */
  earmarks() {
    if (!this.store.earmarks) return { setup: null, result: null, problems: [] };
    return this.cached(`earmarks:${today()}`, () => earmarks(this.store, this.engine, today()));
  }

  goals() {
    return this.cached(`goals:${today()}`, () => goalsProgress(this.store, this.engine, today(), this.coverageIndex));
  }

  budgets(month?: string) {
    const now = today();
    const m = month && /^\d{4}-\d{2}$/.test(month) ? month : monthKey(now);
    return this.cached(`budgets:${m}:${now}`, () => budgets(this.store, m, now, this.coverageIndex));
  }

  projections(opts: ProjectionOptions) {
    return this.cached(`proj:${JSON.stringify(opts)}:${today()}`, () => projections(this.store, this.engine, opts));
  }

  /** Where the Planning Lab starts (docs/FORMULAS.md §23): your own figures and assumptions, never a company's. */
  planning() {
    return this.cached(`planning:${today()}`, () => planningDefaults(this.store, this.engine, { allowances: (ty) => this.allowances(ty), investments: () => this.investments(), coverage: this.coverageIndex }, today()));
  }

  allowances(taxYear?: string) {
    return this.cached(`allow:${taxYear ?? ''}:${today()}`, () => allowances(this.store, taxYear, today(), this.engine));
  }

  selfAssessment(taxYear?: string) {
    return this.cached(`sa:${taxYear ?? ''}:${today()}`, () => selfAssessment(this.store, taxYear, this.engine));
  }

  /** Investments today; with `live`, an account's live reading stands for its value (pages only: agents get the recorded values). */
  investments(live?: LiveOverrides) {
    return this.cached(`inv:${today()}:${liveKey(live)}`, () => investments(this.store, this.engine, live));
  }

  monthly() {
    return this.cached(`monthly:${today()}`, () => monthlyChecklist(this.store, this.engine));
  }

  capture() {
    return this.cached(`capture:${today()}`, () => captureList(this.store));
  }

  health() {
    return this.cached(`health:${today()}`, () => {
      const now = today();
      const coverage = this.coverage();
      const engine = this.engine;
      // Back to the start of the oldest tax year whose return can still be sent or corrected, or the
      // grid's first month if that is earlier (docs/FORMULAS.md §3). Valued accounts a tax figure
      // rests on (an ISA's subscriptions, a pension's contributions) are listed beside the ledgers.
      const open = oldestOpenTaxYear(now);
      const from = minDate(coverage.months.length ? `${coverage.months[0]}-01` : now, open.start)!;
      return {
        ...dataHealth(this.store, engine),
        coverage,
        coverageGaps: this.coverageIndex.gaps(engine, from, now, taxFigureAccounts(this.store)),
        handovers: handovers(this.store, engine),
        closedHolding: closedHolding(this.store, engine),
        openTaxYear: { label: open.label, start: open.start, correctBy: saCorrectBy(open) },
        confirmations: this.store.coverageConfirmations.map((c) => ({ ...c, name: this.store.account(c.accountId)?.name ?? c.accountId, now: engine.evidence(c.accountId, c.from, c.to) })),
      };
    });
  }

  summary(importCounts: Record<string, number>, live?: LiveOverrides): SummaryResponse {
    const now = today();
    return this.cached(`summary:${now}:${JSON.stringify(importCounts)}:${liveKey(live)}`, () => {
      const engine = this.engine;
      // Today's estate counts an account's live reading when it stands for today (FORMULAS.md §9).
      const e = estateOn(this.store, engine, now, live);
      const accounts = this.accountSummaries(live);
      const ty = taxYearOf(now);
      const missingRates = [...new Set(accounts.filter((a) => a.includeInNetWorth && a.balance !== null && a.balance !== 0 && a.balanceGBP === null).map((a) => a.currency))].sort();
      // A change is only measured from a day the estate is fully known: comparing with an estate
      // that left some accounts out would show their arrival as growth.
      const anyData = firstDataDate(this.store, engine) !== null;
      const compare = ({ id, label, since }: { id: string; label: string; since: string }) => {
        const missing = [...new Set([...missingRates, ...missingRatesOn(this.store, engine, since)])].sort();
        if (missing.length || !anyData || !estateKnownOn(this.store, engine, since)) return { id, label, since, change: null, pct: null, ...(missing.length ? { missingRates: missing } : {}) };
        const then = estateOn(this.store, engine, since).total;
        const change = Math.round((e.total - then) * 100) / 100;
        return { id, label, since, change, pct: then !== 0 ? change / Math.abs(then) : null };
      };
      const deltas = changePeriods(now).filter((p) => p.id !== 'month').map(compare);
      // Saving and runway from the last 3 full months (or, after a first import, the days so far),
      // using covered time only.
      const set = new AssumptionSet(this.store.assumptions, now);
      const [recent] = standardPeriods(now, this.coverageIndex);
      const b = computeBaseline(this.store, this.coverageIndex, recent!.from, recent!.to, set);
      const accessible = [...e.access.entries()].filter(([k]) => k === 'now').reduce((s, [, v]) => s + v, 0);
      const kpis = b.available
        ? {
            savingsRate: b.monthly.income > 0 ? (b.monthly.income - b.monthly.spending) / b.monthly.income : null,
            monthlySaving: b.monthly.net,
            monthlySpending: b.monthly.spending,
            runwayMonths: b.monthly.spending > 0 ? Math.round((accessible / b.monthly.spending) * 10) / 10 : null,
            confidence: b.confidence,
            basis: b.basis.kind === 'months' ? `${b.basis.months.length} complete month${b.basis.months.length > 1 ? 's' : ''}` : `${b.basis.days} covered days`,
          }
        : { savingsRate: null, monthlySaving: null, monthlySpending: null, runwayMonths: null, confidence: 'low' as const, basis: b.reason ?? 'Not enough data yet' };
      const monthToDate = monthToDateSpending(this.store, this.coverageIndex, now);
      const cov = this.coverageIndex.summary(3, now);
      const alerts: Alert[] = [];
      const health = this.health();
      const errors = health.issues.filter((i) => i.severity === 'error');
      if (errors.length) {
        alerts.push({ id: 'issues', level: 'critical', title: `${errors.length} problem${errors.length > 1 ? 's' : ''} in the data files`, detail: errors[0]!.message, action: { label: 'Review', href: '/settings#health' } });
      }
      if (importCounts.review) {
        alerts.push({ id: 'review', level: 'info', title: `${importCounts.review} import${importCounts.review > 1 ? 's' : ''} waiting for review`, action: { label: 'Review', href: '/import' } });
      }
      if (importCounts.failed) alerts.push({ id: 'failed', level: 'warning', title: `${importCounts.failed} import${importCounts.failed > 1 ? 's' : ''} failed`, action: { label: 'See why', href: '/import' } });
      // While the capture list has open items it is the to-do list, and the monthly nudge would name the same accounts.
      const capture = this.capture();
      if (capture.open) {
        const next = capture.items.filter((i) => !i.skipped && !i.done);
        alerts.push({
          id: 'capture',
          level: 'info',
          title: `Capture list: ${capture.asksDone} of ${capture.asks} things collected`,
          detail: `Next: ${next
            .slice(0, 4)
            .map((i) => i.title)
            .join(', ')}${next.length > 4 ? ` and ${next.length - 4} more` : ''}`,
          action: { label: 'Open the list', href: '/import#capture' },
        });
      }
      const monthly = this.monthly();
      const due = monthly.items.filter((i) => i.due);
      if (due.length && this.store.accounts.length && !capture.open) {
        alerts.push({
          id: 'monthly',
          level: 'info',
          title: `Monthly update: ${due.length} of ${monthly.total} accounts need new data`,
          detail: due
            .slice(0, 4)
            .map((d) => d.name)
            .join(', '),
          action: { label: 'Update', href: '/import' },
        });
      }
      // Budgets over, or on pace to go over, this month (FORMULAS §15): computed, not inferred.
      const hot = budgetAlerts(this.budgets());
      if (hot.length) {
        const say = (l: (typeof hot)[number]) => (l.status === 'over' ? `${l.name} is ${formatMoney(-l.left, { decimals: 0 })} over` : `${l.name} is heading for ${formatMoney(l.projected ?? l.spent, { decimals: 0 })} of ${formatMoney(l.monthly, { decimals: 0 })}`);
        alerts.push({
          id: 'budgets',
          level: 'warning',
          title: hot.length === 1 ? `${hot[0]!.name}: ${hot[0]!.status === 'over' ? 'over budget' : 'on pace to go over budget'}` : `${hot.length} budgets over or on pace to go over`,
          detail: `${hot.slice(0, 3).map(say).join('; ')}.`,
          action: { label: 'Budgets', href: '/spending#budgets' },
        });
      }
      if (health.gaps.length) {
        const g = health.gaps[0]!;
        alerts.push({ id: 'gaps', level: 'warning', title: `${health.gaps.length} balance gap${health.gaps.length > 1 ? 's' : ''} (missing statements?)`, detail: `${g.name}: ${formatMoney(g.difference)} unexplained between ${g.from} and ${g.to}.`, action: { label: 'Details', href: '/settings#health' } });
      }
      // Money that left one account with nowhere for it to go (docs/FORMULAS.md §9).
      const carried = (health.handovers ?? []).filter((h) => h.status === 'unexplained');
      const held = health.closedHolding ?? [];
      if (carried.length || held.length) {
        const n = carried.length + held.length;
        const h = carried[0];
        const c = held[0];
        alerts.push({
          id: 'unaccounted',
          level: 'warning',
          title: `Money unaccounted for in ${n} account${n > 1 ? 's' : ''}`,
          detail: h
            ? `${h.newer.name} starts on ${formatMoney(h.opening!)}, but ${h.older.name}, which it carries on from, ended on ${formatMoney(h.closing!)}.`
            : `${c!.name} closed on ${formatDate(c!.closedOn)} ${c!.balance > 0 ? 'with' : 'owing'} ${formatMoney(Math.abs(c!.balance))}, and nothing shows the money leaving.`,
          action: { label: 'Details', href: '/settings#health' },
        });
      }
      for (const currency of missingRates) {
        alerts.push({ id: `exchange-rate-${currency}`, level: 'warning', title: `No exchange rate for ${currency}`, detail: `Estate value leaves out balances in ${currency}. Add a rate to include them and see changes in value.`, action: { label: 'Settings', href: '/settings#extraction' } });
      }
      // An exchange rate too old to stand for today, with none in Settings instead (docs/FORMULAS.md §2).
      for (const currency of [...new Set(this.store.accounts.filter((a) => a.status === 'open' && a.includeInNetWorth).map((a) => a.currency))].sort()) {
        const r = fxBookOf(this.store).rateOn(currency, now);
        if (r?.source === 'fallback' && r.rateDate && r.rateDate < now) alerts.push({ id: `exchange-rate-${currency}`, level: 'warning', title: `The exchange rate for ${currency} is from ${formatDate(r.rateDate, { year: true })}`, detail: `It is the last one recorded, so your accounts in ${currency} are counted at it. Add today’s in Settings.`, action: { label: 'Settings', href: '/settings' } });
      }
      for (const f of health.fscs.filter((x) => x.near)) {
        alerts.push({
          id: `fscs-${f.group}`,
          level: 'warning',
          title: `${formatMoney(f.total, { decimals: 0 })} with ${f.institutions.join(' / ')}`,
          detail: f.over ? `Above the ${formatMoney(f.limit, { decimals: 0 })} FSCS limit for one banking licence.` : `Close to the ${formatMoney(f.limit, { decimals: 0 })} FSCS limit for one banking licence.`,
        });
      }
      // A director's loan you owe the company, or one over the benefit threshold this tax year (UK_RULES.md, "Companies").
      for (const d of health.directorLoans ?? []) {
        for (const w of d.warnings) alerts.push({ id: `director-loan-${w.kind}-${d.accountId}`, level: 'warning', title: w.title, detail: w.detail, action: { label: 'Director’s loan', href: `/accounts/${d.accountId}` } });
      }
      if (!this.store.profile.dateOfBirth) {
        alerts.push({ id: 'profile', level: 'info', title: 'Add your date of birth', detail: 'It drives LISA, cash-ISA and pension-age rules.', action: { label: 'Settings', href: '/settings' } });
      }
      // Rates that end soon (a promotional rate, a boost, a fixed term), from the accounts' latest terms.
      alerts.push(...termsAlerts(this.store, now));
      // Pay owed (timesheet work, and payslips you said are owed): pending beside the estate, never in it.
      const owed = owedPay(this.earned(), owedPayslips(this.store));
      if (owed?.late) {
        const late = owed.items.filter((i) => i.status === 'late');
        alerts.push({
          id: 'owed-pay',
          level: 'warning',
          title: `Pay owed by ${[...new Set(late.map((i) => i.payroll))].join(' and ')} has not arrived`,
          detail: `${formatMoney(late.reduce((s, i) => s + i.gross, 0))} before tax, expected about ${late.map((i) => i.payDate).join(', ')}. Import the payslip or the statement it went into.`,
          action: { label: 'Pay', href: '/tax/pay' },
        });
      }
      const daysLeft = daysLeftInTaxYear(now);
      if (daysLeft <= 60) {
        const al = this.allowances();
        if (al.isa.remaining > 0) alerts.push({ id: 'tye', level: 'info', title: `${daysLeft} days left in ${ty.label}`, detail: `${formatMoney(al.isa.remaining, { decimals: 0 })} of ISA allowance unused.`, action: { label: 'Tax year', href: '/tax' } });
      }
      // Self Assessment for the two tax years before this one: tell HMRC, send the return, pay (FORMULAS.md §11).
      for (const back of [1, 2]) alerts.push(...selfAssessmentAlerts(this.selfAssessment(taxYear(ty.startYear - back).label), now));
      const liveAccounts = liveList(live).flatMap((l) => {
        const account = this.store.account(l.accountId);
        return account?.includeInNetWorth ? [{ accountId: l.accountId, name: account.name, feed: l.feed, at: l.at }] : [];
      });
      return {
        asOf: now,
        estate: { value: e.total, assets: e.assets, liabilities: e.liabilities, ...(missingRates.length ? { missingRates } : {}) },
        ...(liveAccounts.length ? { live: liveAccounts } : {}),
        deltas,
        groups: WRAPPER_GROUPS.map((id) => ({ id, label: WRAPPER_GROUP_LABELS[id], value: e.wrapper.get(id) ?? 0 })).filter((g) => g.value !== 0),
        access: ACCESS_GROUPS.map((id) => ({ id, label: ACCESS_GROUP_LABELS[id], value: e.access.get(id) ?? 0 })).filter((g) => g.value !== 0),
        accounts,
        alerts,
        imports: importCounts,
        taxYear: { label: ty.label, daysLeft, start: ty.start, end: ty.end },
        hasData: this.store.accounts.length > 0,
        kpis,
        monthToDate,
        coverage: { lastCompleteMonth: cov.lastCompleteMonth, jointTo: cov.jointTo, limiting: b.basis.limiting.slice(0, 5) },
        owed,
      };
    });
  }
}
