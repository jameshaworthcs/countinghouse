// Seven of Ask's tools (ask-tools.ts): each gives what a page of the app shows, as that page works it
// out, and adds nothing of its own. Yours alone: none looks at a company's accounts or books.
//
// - `section` says how much: 'summary' unless asked, its totals first; the others give the lists behind it.
// - Every result is bounded here, by whole rows (`rows`): what is left out is counted beside the list, and
//   the totals cover it all. Ask cuts a result to size again by whole entries (`fitResult`), which these
//   are made to stay under.
// - Money is in pounds and rates are per cent, in fields whose names say so: a figure in an answer is told
//   from another by its field (ask-figures.ts).
// - What has not happened is under a field called `projected`, always: the app never marks a figure from
//   one as computed, and labels the answer (ask-labels.ts). The projection tool's whole result is.
// - No PAYE reference, payroll or National Insurance number, and no account or document number, is given:
//   a question needs none (docs/AGENTS.md §2).

import { ACCOUNT_TYPE_META } from '../shared/accounts';
import type { AssumptionInUse, PayMonth, SourcedValue } from '../shared/api';
import { addDays, addMonths, diffDays, isISODate, today, type ISODate } from '../shared/dates';
import { formatMoney, fromMinor, sumMoney, toMinor } from '../shared/money';
import type { TermsRate } from '../shared/schema';
import { RATE_NAMES } from '../shared/terms';
import { parseTaxYear, taxYear as makeTaxYear, taxYearOf } from '../shared/uk';
import type { Analytics } from './analytics';
import { agreementsView } from './analytics/agreements';
import { interestAccounts, isaAccountsOf, pensionAccountsOf } from './analytics/allowances';
import { owedPay, owedPayslips } from './analytics/earned';
import { termsView } from './analytics/terms';
import { HostToolError } from './models/tool-loop';
import type { Store } from './store';

export const VIEW_TOOLS = ['investments', 'tax_year', 'self_assessment', 'pay', 'projection', 'commitments', 'plans'] as const;
export type ViewTool = (typeof VIEW_TOOLS)[number];

/** The parts each tool gives: the first when none is asked for. */
export const SECTIONS = {
  investments: ['summary', 'holdings', 'returns', 'fees'],
  tax_year: ['summary', 'isa', 'lisa', 'pension', 'savings', 'dividends'],
  self_assessment: ['summary', 'boxes', 'missing'],
  pay: ['summary', 'payslips', 'hmrc', 'owed'],
  projection: ['summary', 'assumptions'],
  commitments: ['summary', 'recurring', 'agreements', 'terms'],
  plans: ['summary', 'budgets', 'goals'],
} as const satisfies Record<ViewTool, readonly string[]>;
export const ALL_SECTIONS: string[] = [...new Set(Object.values(SECTIONS).flat())];

export const VIEW_HELP: Record<ViewTool, string> = {
  investments: 'investments(accounts?, section? "summary"|"holdings"|"returns"|"fees"): ISAs, pensions and other investments. summary: value, what was paid in, growth and yearly charges, in all and by account, how they are spread, and the retirement outlook (projected). holdings: each fund held, its units, price, value, cost and gain, on the day of the latest list. returns: growth, the yearly return on the money paid in, and the valuations. fees: what each account costs a year, and its rates.',
  tax_year: 'tax_year(taxYear? "2026/27", section? "summary"|"isa"|"lisa"|"pension"|"savings"|"dividends"): a tax year’s allowances (this one by default): how much of the ISA, Lifetime ISA, pension, savings interest and dividend allowances is used and left, and the income tax band. A section gives the payments behind one, and which days have no data. used is a minimum, and remaining a maximum, when incomplete says so.',
  self_assessment: 'self_assessment(taxYear?, section? "summary"|"boxes"|"missing"): your Self Assessment return as the app prepares it, for the last finished tax year by default. summary: income, the tax for the year, what was taken off already, what is left to pay or due back and by when, and whether it is ready. boxes: each box of the return with a figure, and where it is from. missing: what is still needed or to check. It helps prepare a return and is no advice: the app adds its own warning to your answer.',
  pay: 'pay(taxYear?, section? "summary"|"payslips"|"hmrc"|"owed"): pay from each job in a tax year (this one by default). summary: gross pay, tax, National Insurance, pension, student loan and net, by job. payslips: each payslip and the payment into the bank it matches. hmrc: what each employer told HMRC beside the payslip, and tax taken on another code than the one issued. owed: work done and not paid yet, with what it should come to (projected).',
  projection: 'projection(scenario? "recent"|"year", on? "YYYY-MM-DD" after today, section? "summary"|"assumptions"): where your net worth heads if the last 3 months ("recent") or 12 ("year") of income and spending carried on, on a day (five years on by default), in today’s money: a middle figure and a low and high one. assumptions: every rate it rests on. The only tool for net worth in the future. All of it is projected: call it that.',
  commitments: 'commitments(section? "summary"|"recurring"|"agreements"|"terms"): what you are committed to. summary: the regular payments’ cost a month and a year, what is due in the next 30 days, agreements to pay (rent, tuition) and rates that end soon. recurring: each regular payment and subscription, with price changes. agreements: each schedule of payments and which are paid. terms: each account’s interest rates, limit and minimum payment.',
  plans: 'plans(month? "YYYY-MM", section? "summary"|"budgets"|"goals"): budgets and goals. summary: each budget with what is spent and left in a month (this one by default), and each goal with what it has, its target and how it stands. budgets: more on each, with what a usual month comes to. goals: the accounts that count, and when a goal is reached (projected).',
};

export interface ViewArgs {
  section?: string | null | undefined;
  taxYear?: string | null | undefined;
  scenario?: string | null | undefined;
  on?: string | null | undefined;
  month?: string | null | undefined;
}

export interface ViewResult {
  result: Record<string, unknown>;
  summary: string;
  href: string;
}

const wrong = (message: string): never => {
  throw new HostToolError(message);
};

// ─── What there is to ask about ──────────────────────────────────────────────────────────────────

/** Whether a tool has anything to give: it is offered only then. */
export function hasView(store: Store, analytics: Analytics, tool: ViewTool): boolean {
  const known = (accounts: readonly { id: string }[]) => accounts.some((a) => analytics.engine.firstDataDate(a.id) !== null);
  switch (tool) {
    case 'investments':
      return analytics.investments().accounts.some((a) => a.value !== null);
    case 'tax_year':
      return store.figures.length > 0 || known([...isaAccountsOf(store), ...pensionAccountsOf(store), ...interestAccounts(store)]);
    case 'self_assessment':
      return store.figures.length > 0 || store.payslips.length > 0 || store.hmrc.length > 0 || known(interestAccounts(store));
    case 'pay':
      return analytics.pay().employers.length > 0 || store.payslips.length > 0 || analytics.earned().length > 0;
    case 'projection':
      return projectionOf(analytics, undefined).scenarios.some((s) => s.available);
    case 'commitments':
      return store.agreements.length > 0 || analytics.recurring().length > 0 || store.accounts.some((a) => store.terms(a.id).length > 0);
    case 'plans':
      return store.budgets.length > 0 || store.goals.length > 0;
  }
}

// ─── Bounded lists, and values as the model reads them ───────────────────────────────────────────

/** The most characters one section's lists take together: well under what Ask gives a result (12,000). */
const LIST_CHARS = 8_500;

/** A list by whole rows, as many as fit, and how many more there are: `{ payslips: […], payslipsLeftOut: 4 }`. */
function rows<K extends string>(key: K, list: readonly object[], most: number, chars = LIST_CHARS): Record<string, unknown> {
  const kept: object[] = [];
  let used = 0;
  for (const r of list.slice(0, most)) {
    used += JSON.stringify(r).length + 1;
    if (used > chars) break;
    kept.push(r);
  }
  return { [key]: kept, ...(kept.length < list.length ? { [`${key}LeftOut`]: list.length - kept.length } : {}) };
}

/** A rate as a percentage, to 2 places: 0.0046 is 0.46. */
const percent = (rate: number): number => Math.round(rate * 10_000) / 100;
/** A field left out when there is nothing to say. */
const some = <T>(key: string, value: T | null | undefined): Record<string, T> => (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length) ? {} : { [key]: value });
const cut = (s: string, most = 160): string => (s.length > most ? `${s.slice(0, most - 1).trimEnd()}…` : s);
const notes = (list: readonly string[], most = 4): Record<string, unknown> => some('notes', list.slice(0, most).map((n) => cut(n, 300)));

function yearOf(given: string | null | undefined, fallback: string): string {
  if (!given) return fallback;
  return (parseTaxYear(given) ?? wrong(`taxYear must be a tax year, like "2025/26" (it was "${given}").`)).label;
}
const yearView = (y: { label: string; start: string; end: string }) => ({ taxYear: y.label, from: y.start, to: y.end });

// ─── The tools ───────────────────────────────────────────────────────────────────────────────────

export function runView(store: Store, analytics: Analytics, tool: ViewTool, args: ViewArgs, accounts: string[] | undefined): ViewResult {
  const sections: readonly string[] = SECTIONS[tool];
  const section = args.section ?? 'summary';
  if (!sections.includes(section)) wrong(`${tool} has the sections ${sections.join(', ')}, not "${section}".`);
  switch (tool) {
    case 'investments':
      return investmentsView(analytics, section, accounts);
    case 'tax_year':
      return taxYearView(analytics, section, args);
    case 'self_assessment':
      return selfAssessmentView(analytics, section, args);
    case 'pay':
      return payView(store, analytics, section, args);
    case 'projection':
      return projectionView(analytics, section, args);
    case 'commitments':
      return commitmentsView(store, analytics, section);
    case 'plans':
      return plansView(analytics, section, args);
  }
}

function investmentsView(analytics: Analytics, section: string, ids: string[] | undefined): ViewResult {
  const all = analytics.investments();
  const list = all.accounts.filter((a) => !ids || ids.includes(a.id));
  if (!list.length) wrong(ids ? 'None of these accounts is an investment, an ISA or a pension: balances gives what they hold.' : 'There are no investments.');
  const known = list.filter((a) => a.value !== null);
  const totals = ids
    ? { value: sumMoney(known.map((a) => a.value!)), ...(known.every((a) => a.contributions !== null && a.growth !== null) ? { paidIn: sumMoney(known.map((a) => a.contributions!)), growth: sumMoney(known.map((a) => a.growth!)) } : {}), annualCharges: sumMoney(known.map((a) => a.charges.annual)) }
    : { value: all.totals.value, ...some('paidIn', all.totals.contributions), ...some('growth', all.totals.growth), ...some('growthPercent', all.totals.growthPct === null ? null : percent(all.totals.growthPct)), pensions: all.totals.pensions, isas: all.totals.isas, annualCharges: all.totals.annualCharges, ...(all.totals.paidInUnknown ? { accountsWithPaidInUnknownCount: all.totals.paidInUnknown } : {}) };
  const head = (a: (typeof list)[number]) => ({ id: a.id, name: a.name, type: a.typeLabel, value: a.value, ...(a.estimated ? { estimated: true } : {}), ...some('estimatedFromHoldingsOf', a.estimatedFrom), ...some('latestData', a.asOf) });
  const href = ids?.length === 1 ? `/accounts/${ids[0]}` : '/investments';
  const summary = `Investments: ${formatMoney(totals.value)}${section === 'summary' ? '' : `, ${section}`}`;
  if (section === 'holdings') {
    const each = Math.floor(LIST_CHARS / list.length);
    return {
      summary,
      href,
      result: {
        note: 'values are as on the day of each list (asOf), not today',
        accounts: list.map((a) => {
          const h = a.holdings;
          if (!h) return { id: a.id, name: a.name, value: a.value, holdings: [], note: 'no list of what it holds has been imported' };
          const total = toMinor(h.totalValue);
          const held = [...h.holdings].sort((x, y) => y.value - x.value);
          return { id: a.id, name: a.name, asOf: h.date, total: h.totalValue, ...some('cash', h.cash), ...rows('holdings', held.map((x) => ({ name: x.name, value: x.value, ...(total ? { percentOfAccount: percent(toMinor(x.value) / total) } : {}), ...some('units', x.units), ...some('price', x.price), ...some('cost', x.costBasis), ...some('gain', x.gain) })), 60, each) };
        }),
      },
    };
  }
  if (section === 'returns') {
    const each = Math.floor(LIST_CHARS / list.length);
    return {
      summary,
      href,
      result: {
        totals,
        note: 'growth is the value less what was paid in; yearlyReturnPercent is money-weighted: what the money paid in has made a year',
        accounts: list.map((a) => ({
          ...head(a),
          ...some('paidIn', a.contributions),
          ...some('growth', a.growth),
          ...some('growthPercent', a.growthPct === null ? null : percent(a.growthPct)),
          ...some('yearlyReturnPercent', a.xirr === null ? null : percent(a.xirr)),
          ...(a.attribution ? { growthSplit: { fromTheInvestments: a.attribution.underlying, fromExchangeRates: a.attribution.currency } } : {}),
          ...rows('valuations', [...a.history].reverse().map((h) => ({ date: h.date, value: h.value, ...some('paidIn', h.contributions) })), 13, each - 400),
        })),
      },
    };
  }
  const sourced = (v: SourcedValue) => ({ percent: percent(v.value), basis: cut(v.basis, 100), ...(v.source === 'fallback' ? { fallback: true } : {}) });
  if (section === 'fees') {
    return {
      summary,
      href,
      result: {
        annualCharges: totals.annualCharges,
        accounts: list.map((a) => ({
          id: a.id,
          name: a.name,
          value: a.value,
          annualCharges: a.charges.annual,
          chargesPercent: percent(a.charges.rate),
          funds: sourced(a.params.fundFee),
          platform: sourced(a.params.platformFee),
          ...(a.params.platformFixed.value ? { platformFixedPerYear: a.params.platformFixed.value } : {}),
          ...(a.charges.drag ? { projected: { costOfCharges: a.charges.drag, years: a.charges.horizonYears, note: 'what charges take off its value by then, in today’s money' } } : {}),
        })),
      },
    };
  }
  const r = all.retirement;
  const band = (b: { p10: number; p50: number; p90: number }) => ({ median: b.p50, low: b.p10, high: b.p90 });
  return {
    summary,
    href,
    result: {
      totals,
      ...(ids ? {} : { spread: all.allocation.map((x) => ({ kind: x.assetClass, value: x.value, percent: percent(x.share) })) }),
      ...rows('accounts', list.map((a) => ({ ...head(a), ...some('paidIn', a.contributions), ...some('growth', a.growth), ...some('growthPercent', a.growthPct === null ? null : percent(a.growthPct)), annualCharges: a.charges.annual })), 30, 6000),
      ...(!ids && r.pot && r.date
        ? {
            projected: {
              note: `your pensions at ${r.age}, and the yearly income they could give, in today’s money`,
              on: r.date,
              pensionPot: band(r.pot),
              ...(r.income ? { pensionIncomePerYear: band(r.income) } : {}),
              ...(r.statePension ? { statePensionPerYear: r.statePension.annual, statePensionBasis: cut(r.statePension.basis), ...some('statePensionFrom', r.statePension.startsOn) } : {}),
              assumptions: r.assumptions.map(assumption),
            },
          }
        : {}),
    },
  };
}

const assumption = (a: AssumptionInUse) => ({ label: a.label, ...(a.unit === 'rate' ? { percent: percent(a.value) } : { value: a.value }), ...(a.range ? (a.unit === 'rate' ? { lowPercent: percent(a.range.low), highPercent: percent(a.range.high) } : { low: a.range.low, high: a.range.high }) : {}), source: a.source === 'owner' ? 'yours' : a.source === 'fallback' ? 'the app’s fallback' : 'researched', basis: cut(a.basis, 120) });

function taxYearView(analytics: Analytics, section: string, args: ViewArgs): ViewResult {
  const a = analytics.allowances(yearOf(args.taxYear, taxYearOf(today()).label));
  const year = { ...yearView(a.taxYear), ...(a.taxYear.daysLeft !== null ? { daysLeft: a.taxYear.daysLeft } : {}) };
  const incomplete = (x: { incomplete: string | null }) => some('incomplete', x.incomplete === null ? null : cut(x.incomplete, 300));
  const isa = { allowance: a.isa.allowance, used: a.isa.used, remaining: a.isa.remaining, ...incomplete(a.isa) };
  const lisa = a.lisa && { allowance: a.lisa.allowance, paidIn: a.lisa.contributed, remaining: a.lisa.remaining, bonusEarned: a.lisa.bonusEarned, bonusReceived: a.lisa.bonusReceived, bonusStillDue: a.lisa.bonusStillDue, ...incomplete(a.lisa) };
  const pension = { allowance: a.pension.annualAllowance, used: a.pension.total, remaining: a.pension.remaining, yours: a.pension.personalGross, employer: a.pension.employer, taxRelief: a.pension.relief, ...incomplete(a.pension) };
  const savings = { interest: a.savings.interest, allowance: a.savings.allowance, remaining: a.savings.remaining, ...incomplete(a.savings) };
  const dividends = { received: a.dividends.amount, allowance: a.dividends.allowance, remaining: a.dividends.remaining };
  const lines = (list: typeof a.isa.lines) => rows('lines', list.map((l) => ({ label: cut(l.label, 200), amount: l.amount, ...some('date', l.date), from: l.source })), 60, 6500);
  const more = (x: { missing: typeof a.isa.missing; confirmedNil: typeof a.isa.confirmedNil; notes: string[] }) => ({
    ...(x.missing.length ? rows('daysWithNoData', x.missing.map((m) => ({ account: m.name, from: m.from, to: m.to })), 12, 1200) : {}),
    ...(x.confirmedNil.length ? rows('daysYouSaidHadNone', x.confirmedNil.map((m) => ({ account: m.name, from: m.from, to: m.to })), 8, 800) : {}),
    ...notes(x.notes),
  });
  const parts: Record<string, () => Record<string, unknown>> = {
    summary: () => ({ isa, ...(lisa ? { lisa } : {}), pension, savings, dividends, incomeTax: { band: a.taxBand.band, incomeCounted: a.taxBand.total, taxable: a.taxBand.taxable, basis: a.taxBand.basis === 'documents' ? 'from P60s and payslips' : a.taxBand.basis === 'estimate' ? 'estimated from your salary or last year’s P60' : 'a minimum: no pay is known' }, note: 'the Lifetime ISA’s allowance is part of the ISA’s' }),
    isa: () => ({ isa: { ...isa, cashIsaLimit: a.isa.cashLimit, cashIsaUsed: a.isa.cashUsed }, ...lines(a.isa.lines), ...more(a.isa) }),
    lisa: () => (a.lisa ? { lisa, ...lines(a.lisa.lines), ...more(a.lisa) } : { note: 'there is no Lifetime ISA' }),
    pension: () => ({ pension, carryForward: a.pension.carryForward.map((c) => ({ year: c.taxYear, unused: c.unused, basis: cut(c.basis, 200) })), ...lines(a.pension.lines), ...more(a.pension) }),
    savings: () => ({ savings: { ...savings, taxBand: a.savings.band }, ...lines(a.savings.lines), ...more(a.savings) }),
    dividends: () => ({ dividends, ...lines(a.dividends.lines) }),
  };
  return { summary: `${a.taxYear.label}: ${section === 'summary' ? `${formatMoney(a.isa.remaining)} of the ISA allowance left` : section}`, href: `/tax?year=${encodeURIComponent(a.taxYear.label)}`, result: { ...year, ...parts[section]!() } };
}

/** The last tax year that has ended: the one a return is for. */
const returnYear = (): string => makeTaxYear(taxYearOf(today()).startYear - 1).label;

function selfAssessmentView(analytics: Analytics, section: string, args: ViewArgs): ViewResult {
  const sa = analytics.selfAssessment(yearOf(args.taxYear, returnYear()));
  const r = sa.taxReturn;
  const year = { ...yearView(sa.taxYear), finished: sa.taxYear.end < today() };
  const href = `/tax/self-assessment?year=${encodeURIComponent(sa.taxYear.label)}`;
  const blockers = r?.readiness.blockers ?? [];
  const items = sa.sections.flatMap((s) => s.items.map((i) => ({ part: s.title, label: cut(i.label), where: cut(i.where, 120), amount: i.amount, status: i.status, basis: cut(i.basis, 120) })));
  const summary = `Self Assessment ${sa.taxYear.label}: ${r ? (r.readiness.ready ? 'ready to check' : `${blockers.length} still to answer or check`) : 'what the app has for it'}`;
  if (section === 'boxes') {
    // A box that is words (a name, a reference) says only that it is filled in: no reference leaves the return.
    const boxes = (r?.pages ?? []).flatMap((p) => p.boxes.filter((b) => b.state !== 'blank').map((b) => ({ page: `${p.form} ${b.page ?? p.page}`, ...some('for', p.instance), box: b.box, label: cut(b.label, 110), ...(b.kind === 'text' ? { filledIn: b.value !== null && b.value !== '' } : { value: b.value }), state: b.state === 'records' ? 'from your records' : b.state === 'yours' ? 'your figure' : b.state === 'nil' ? 'none' : b.state === 'missing' ? 'missing' : 'to check' })));
    // The ones with a figure, or needing one, before the many that are nothing.
    const ranked = [...boxes.filter((b) => b.state !== 'none'), ...boxes.filter((b) => b.state === 'none')];
    return { summary, href, result: { ...year, ready: r?.readiness.ready ?? false, ...(r ? { boxesCount: boxes.length, ...rows('boxes', ranked, 80) } : { note: 'this year’s forms are not in the app: what it has for them, by item', ...rows('items', items, 60) }) } };
  }
  if (section === 'missing') {
    return {
      summary,
      href,
      result: {
        ...year,
        ready: r?.readiness.ready ?? false,
        stillNeededCount: blockers.length,
        ...rows('stillNeeded', blockers.map((b) => ({ kind: b.kind === 'question' ? 'to answer' : b.kind === 'not-covered' ? 'not covered by the app' : b.kind === 'check' ? 'to check' : 'missing', what: cut(b.text, 260) })), 40, 5500),
        ...rows('toImport', sa.checklist.filter((c) => !c.done).map((c) => ({ what: cut(c.label, 160), ...some('detail', c.detail && cut(c.detail)) })), 12, 2000),
        ...(r ? {} : rows('items', items.filter((i) => i.status === 'missing' || i.status === 'check'), 30, 2500)),
      },
    };
  }
  const owed = r?.owed;
  // An overpayment counts against the first payment on account: more than covers it, and January has a credit, not a bill.
  const january = owed?.withoutCoding.dueJanuary ?? 0;
  const poa = owed?.withoutCoding.poa;
  return {
    summary,
    href,
    result: {
      ...year,
      returnDueBy: sa.taxYear.filingDeadline,
      paymentDueBy: sa.taxYear.paymentDeadline,
      sendsReturns: sa.ownerStatus.sendsReturns,
      ...some('youSaid', sa.ownerStatus.status),
      ...(r && owed
        ? {
            ready: r.readiness.ready,
            stillNeededCount: blockers.length,
            income: { total: r.calculation.totalIncome, personalAllowance: r.calculation.personalAllowance, taxable: r.calculation.taxableIncome },
            tax: { forTheYear: owed.liability, takenOffAlready: owed.deductedAtSource, ...(owed.paymentsOnAccountMade ? { paidOnAccountAlready: owed.paymentsOnAccountMade } : {}), balance: owed.balance, ...(owed.balance < 0 ? { dueBack: fromMinor(-toMinor(owed.balance)) } : { leftToPay: owed.balance }) },
            payments: { januaryDue: Math.max(0, january), ...(poa?.reason === 'due' ? { ...(january < 0 ? { januaryCredit: fromMinor(-toMinor(january)) } : {}), firstPaymentOnAccount: poa.first } : {}), januaryOn: owed.januaryDue, julyDue: owed.withoutCoding.dueJuly, julyOn: owed.julyDue },
            // What the code does not collect is still to pay: the payments on account, when there are any.
            ...(owed.withCoding ? { orThroughYourTaxCode: { amount: owed.withCoding.coded, ifSentBy: owed.withCoding.by, januaryStillDue: owed.withCoding.dueJanuary, julyStillDue: owed.withCoding.dueJuly } } : {}),
          }
        : { note: 'this year’s forms are not in the app: what it has for them, by item', ...rows('items', items, 40, 5000) }),
      ...(sa.settlement ? { hmrcWorkedOut: { outcome: sa.settlement.outcome, ...some('amount', sa.settlement.amount), outstanding: sa.settlement.outstanding, asOf: sa.settlement.asOf } } : {}),
      deadlines: sa.deadlines.map((d) => ({ date: d.date, what: cut(d.what, 140), done: d.done, passed: d.passed })),
      ...(sa.mayNeedToFile.length ? { mayNeedToFile: sa.mayNeedToFile.map((m) => ({ reason: m.reason, mustTellHmrc: m.requiresNotice })) } : {}),
    },
  };
}

function payView(store: Store, analytics: Analytics, section: string, args: ViewArgs): ViewResult {
  const p = analytics.pay(args.taxYear ? yearOf(args.taxYear, '') : undefined);
  const year = yearView(p.taxYear);
  const href = `/tax/pay?year=${encodeURIComponent(p.taxYear.label)}`;
  const slips = (months: readonly PayMonth[]) => months.filter((m) => m.status !== 'no-payslip');
  const sum = (months: readonly PayMonth[], k: 'gross' | 'tax' | 'ni' | 'pension' | 'studentLoan' | 'expectedNet') => {
    const has = slips(months).flatMap((m) => (m[k] === null ? [] : [m[k]]));
    return has.length ? sumMoney(has) : null;
  };
  const totals = (months: readonly PayMonth[]) => ({ payslipsCount: slips(months).length, ...some('gross', sum(months, 'gross')), ...some('tax', sum(months, 'tax')), ...some('nationalInsurance', sum(months, 'ni')), ...some('pension', sum(months, 'pension')), ...some('studentLoan', sum(months, 'studentLoan')), ...some('net', sum(months, 'expectedNet')), arrivedInTheBank: sumMoney(months.flatMap((m) => (m.paidIn ? [m.paidIn.amount] : []))) });
  const every = p.employers.flatMap((e) => e.months.map((m) => ({ e, m }))).sort((a, b) => (b.m.payDate ?? '').localeCompare(a.m.payDate ?? ''));
  const owed = owedPay(analytics.earned(), owedPayslips(store));
  const all = totals(every.map((x) => x.m));
  const gross = sum(every.map((x) => x.m), 'gross');
  const summary = `Pay in ${p.taxYear.label}: ${gross === null ? 'no payslips' : `${formatMoney(gross)} gross`}`;
  if (section === 'payslips') return { summary, href, result: { ...year, totals: all, ...rows('payslips', every.map(({ e, m }) => ({ employer: e.payer, ...some('date', m.payDate), ...some('gross', m.gross), ...some('tax', m.tax), ...some('nationalInsurance', m.ni), ...some('pension', m.pension), ...some('studentLoan', m.studentLoan), ...some('net', m.expectedNet), ...(m.paidIn ? { arrived: m.paidIn.amount, arrivedOn: m.paidIn.date } : {}), status: m.status, ...some('taxCode', m.taxCode) })), 60) } };
  if (section === 'hmrc') {
    const told = every.filter(({ m }) => m.hmrc);
    return {
      summary,
      href,
      result: {
        ...year,
        ...(told.length ? { totals: { taxablePay: sumMoney(told.map(({ m }) => m.hmrc!.taxablePay)), tax: sumMoney(told.map(({ m }) => m.hmrc!.tax)) } } : { note: 'no page of HMRC’s showing what employers reported has been imported for this year' }),
        ...rows('reported', told.map(({ e, m }) => ({ employer: e.payer, date: m.hmrc!.payDate, taxablePay: m.hmrc!.taxablePay, tax: m.hmrc!.tax, ...some('nationalInsurance', m.hmrc!.ni), ...(m.tax !== null && toMinor(m.tax) !== toMinor(m.hmrc!.tax) ? { taxOnPayslip: m.tax } : {}) })), 40, 6000),
        ...rows('taxedOnAnotherCode', every.flatMap(({ e, m }) => (m.check ? [{ employer: e.payer, ...some('date', m.payDate), code: m.check.code, issuedOn: m.check.issuedOn, taxOnThatCode: m.check.tax, taxTaken: m.check.taken }] : [])), 12, 1800),
        codes: p.employers.flatMap((e) => (e.codes ?? []).slice(-3).map((c) => ({ employer: e.payer, date: c.date, code: c.code }))).slice(0, 12),
      },
    };
  }
  if (section === 'owed') {
    return {
      summary,
      href,
      result: owed
        ? { owed: { gross: owed.gross, late: owed.late }, ...rows('items', owed.items.map((i) => ({ employer: i.payroll, gross: i.gross, kind: i.kind ?? 'timesheet', late: i.status === 'late', projected: { ...some('net', i.net), ...some('payDate', i.payDate) } })), 30) }
        : { note: 'no pay is owed, as far as the timesheets and payslips imported say' },
    };
  }
  return {
    summary,
    href,
    result: {
      ...year,
      totals: all,
      ...rows('employers', p.employers.map((e) => ({ employer: e.payer, ...some('startedOn', e.startedOn), ...some('endedOn', e.endedOn), ...totals(e.months), ...(e.gaps?.length ? { payOnNoPayslip: sumMoney(e.gaps.map((g) => g.amount)) } : {}) })), 12, 4000),
      ...(every.some(({ m }) => m.status === 'no-payslip') ? { paymentsWithNoPayslipCount: every.filter(({ m }) => m.status === 'no-payslip').length } : {}),
      ...(owed ? { owed: { gross: owed.gross, late: owed.late } } : {}),
      note: 'gross, tax, National Insurance, pension, student loan and net are the payslips’ added up; arrivedInTheBank is what was paid into your accounts',
    },
  };
}

/** The furthest a projection goes: 40 years. */
const MOST_MONTHS = 480;
const projectionOf = (analytics: Analytics, on: ISODate | undefined) => {
  const months = on ? Math.ceil(diffDays(today(), on) / 30.4375) + 1 : 60;
  return analytics.projections({ months: Math.min(MOST_MONTHS, Math.max(6, months)) });
};

function projectionView(analytics: Analytics, section: string, args: ViewArgs): ViewResult {
  const now = today();
  const on = args.on || undefined;
  if (on !== undefined && (!isISODate(on) || on <= now)) wrong(`on must be a day after today, YYYY-MM-DD (it was "${on}"): balances and month give what is past.`);
  if (on !== undefined && on > addMonths(now, MOST_MONTHS)) wrong('A projection goes 40 years at most.');
  const p = projectionOf(analytics, on);
  const available = p.scenarios.filter((s) => s.available);
  if (!available.length) wrong(`There is not enough data for a projection: ${p.scenarios[0]?.reason ?? 'no complete month yet'}`);
  const scenario = args.scenario ? (available.find((s) => s.id === args.scenario) ?? wrong(`scenario must be one of ${available.map((s) => `"${s.id}" (${s.label})`).join(', ')}.`)) : available[0]!;
  const pointOn = (id: string) => {
    const points = p.series.find((s) => s.id === id)!.points;
    return points.find((x) => on !== undefined && x.date >= on) ?? points.at(-1)!;
  };
  const at = pointOn(scenario.id);
  const assumptions = p.assumptions.map(assumption);
  const summary = `Projection, ${scenario.label.toLowerCase()}: ${formatMoney(at.total, { decimals: 0 })} on ${at.date}`;
  if (section === 'assumptions') {
    const rate = (v: SourcedValue | undefined, key: string) => (v ? { [`${key}Percent`]: percent(v.value) } : {});
    return {
      summary,
      href: '/assumptions',
      result: {
        assumptions,
        ...rows('accounts', p.accounts.filter((a) => a.value !== 0).map((a) => ({ name: a.name, kind: ACCOUNT_TYPE_META[a.type].label, value: a.value, ...(a.netGrowth !== undefined ? { ...rate(a.expectedReturn, 'expectedReturn'), ...rate(a.volatility, 'volatility'), feesPercent: percent(a.fundFee.value + a.platformFee.value), growthAfterFeesPercent: percent(a.netGrowth), basis: cut(a.expectedReturn.basis, 120) } : { ...rate(a.interest, 'interest'), ...rate(a.growth, 'growth'), ...some('basis', (a.interest ?? a.growth) && cut((a.interest ?? a.growth)!.basis, 120)) }) })), 40, 6500),
      },
    };
  }
  const series = p.series.find((s) => s.id === scenario.id)!.points;
  const yearly = series.filter((x) => x.month > 0 && x.month % 12 === 0 && x.date <= at.date);
  return {
    summary,
    href: '/projections',
    result: {
      scenario: { id: scenario.id, label: scenario.label, from: scenario.from, to: scenario.to, confidence: scenario.confidence, incomePerMonth: scenario.monthly.income, spendingPerMonth: scenario.monthly.spending, leftOverPerMonth: scenario.monthly.net },
      money: 'today’s money: inflation is taken off',
      today: { date: p.startDate, netWorth: { total: p.start.total }, cash: p.start.cash, investments: p.start.market, pensions: p.start.pension, property: p.start.property, debts: p.start.debt },
      projected: { on: at.date, netWorth: { median: at.band.p50, low: at.band.p10, high: at.band.p90 }, cash: at.cash, investments: at.market, pensions: at.pension, property: at.property, debts: at.debt, note: 'low and high are the 10th and 90th percentiles: 8 in 10 fall between' },
      ...rows('path', (yearly.length > 12 ? yearly.filter((x) => (x.month / 12) % 5 === 0) : yearly).map((x) => ({ date: x.date, netWorth: { median: x.band.p50, low: x.band.p10, high: x.band.p90 } })), 12, 1800),
      otherScenarios: available.filter((s) => s.id !== scenario.id).map((s) => ({ id: s.id, label: s.label, netWorth: { median: pointOn(s.id).band.p50 }, leftOverPerMonth: s.monthly.net })),
      assumptions,
    },
  };
}

const rateView = (r: TermsRate) => ({ kind: RATE_NAMES[r.applies], ratePercent: r.rate, ...some('basis', r.basis), ...(r.per ? { perMonth: true } : {}), ...some('until', r.until), ...some('balanceAtIt', r.balance), ...some('label', r.label) });

function commitmentsView(store: Store, analytics: Analytics, section: string): ViewResult {
  const now = today();
  const every = analytics.recurring();
  const active = every.filter((r) => r.active).sort((a, b) => b.monthlyCost - a.monthlyCost);
  const regular = { regularPaymentsCount: active.length, costPerMonth: sumMoney(active.map((r) => r.monthlyCost)), costPerYear: sumMoney(active.map((r) => r.annualCost)) };
  const agreements = agreementsView(store, now);
  const open = agreements.map((v) => {
    const due = v.payments.filter((p) => p.status === 'upcoming' || p.status === 'due');
    return { v, due, payments: v.payments.filter((p) => p.status !== 'cancelled') };
  });
  const agreed = ({ v, due }: (typeof open)[number]) => ({ name: v.agreement.name, with: v.agreement.counterparty, direction: v.agreement.direction === 'in' ? 'pays you' : v.agreement.paidBy ? `paid for you by ${v.agreement.paidBy}` : 'you pay', from: v.agreement.from, ...some('until', v.agreement.until), ...some('total', v.agreement.total), stillToCome: sumMoney(due.map((p) => p.amount)), stillToComeCount: due.length, ...(due[0] ? { next: { date: due[0].due, amount: due[0].amount } } : {}) });
  const accounts = store.accounts.filter((a) => a.status === 'open').map((a) => ({ a, t: termsView(store, a.id, now) })).filter(({ t }) => t.records > 0);
  const summary = `${active.length} regular payment${active.length === 1 ? '' : 's'}, ${formatMoney(regular.costPerMonth)} a month${agreements.length ? `; ${agreements.length} agreement${agreements.length === 1 ? '' : 's'}` : ''}`;
  if (section === 'recurring') {
    const row = (r: (typeof every)[number]) => ({ payee: r.payee, category: r.categoryName, every: r.cadence, amount: r.typicalAmount, costPerMonth: r.monthlyCost, costPerYear: r.annualCost, count: r.count, lastOn: r.lastDate, ...(r.active ? { nextOn: r.nextDate } : {}), ...(r.priceChange ? { priceChange: { was: r.priceChange.from, now: r.priceChange.to, on: r.priceChange.date } } : {}) });
    return { summary, href: '/spending', result: { ...regular, ...rows('regular', active.map(row), 60, 7000), ...rows('stopped', every.filter((r) => !r.active).map(row), 10, 1500) } };
  }
  if (section === 'agreements') {
    if (!open.length) return { summary, href: '/spending', result: { note: 'no agreement to pay is recorded' } };
    const each = Math.floor(LIST_CHARS / open.length) - 350;
    return { summary, href: '/spending', result: { agreements: open.map((x) => ({ ...agreed(x), soFar: x.v.paid, ...rows('payments', x.payments.map((p) => ({ date: p.due, amount: p.amount, status: p.status === 'unseen' ? 'no payment found' : p.status === 'documented' ? 'paid, its document says' : p.status, ...(p.paid?.difference ? { paidDifference: p.paid.difference } : {}) })), 60, Math.max(300, each)) })) } };
  }
  if (section === 'terms') {
    return { summary, href: '/accounts', result: accounts.length ? rows('accounts', accounts.map(({ a, t }) => ({ id: a.id, name: a.name, ...(t.rates ? { asOf: t.rates.asOf, rates: t.rates.rates.slice(0, 6).map(rateView) } : {}), ...(t.limit ? { limit: t.limit.value } : {}), ...(t.minimum ? { minimumPayment: { amount: t.minimum.amount, ...some('due', t.minimum.due) } } : {}) })), 40) : { note: 'no document has given an account’s terms' } };
  }
  const soon = addDays(now, 30);
  const due = [
    ...active.filter((r) => r.nextDate >= now && r.nextDate <= soon).map((r) => ({ date: r.nextDate, to: r.payee, amount: r.typicalAmount, kind: 'regular payment' })),
    ...open.filter(({ v }) => v.agreement.direction !== 'in' && !v.agreement.paidBy).flatMap(({ v, due: d }) => d.filter((p) => p.due <= soon).map((p) => ({ date: p.due, to: v.agreement.counterparty, amount: p.amount, kind: `agreement: ${v.agreement.name}` }))),
  ].sort((a, b) => a.date.localeCompare(b.date));
  return {
    summary,
    href: '/spending',
    result: {
      ...regular,
      ...rows('largest', active.slice(0, 12).map((r) => ({ payee: r.payee, category: r.categoryName, every: r.cadence, amount: r.typicalAmount, costPerMonth: r.monthlyCost })), 12, 2000),
      ...rows('dueInTheNext30Days', due, 25, 2800),
      ...(due.some((d) => d.kind === 'regular payment') && open.length ? { note: 'an agreement’s payment can be a regular one too: they are not added up together' } : {}),
      ...rows('agreements', open.map(agreed), 12, 2500),
      ...rows('ratesEndingSoon', accounts.flatMap(({ a, t }) => t.ending.map((e) => ({ account: a.name, ...rateView(e.rate), days: e.days }))), 10, 1200),
      ...(every.some((r) => r.active && r.priceChange) ? rows('priceChanges', active.flatMap((r) => (r.priceChange ? [{ payee: r.payee, was: r.priceChange.from, now: r.priceChange.to, on: r.priceChange.date }] : [])), 10, 1000) : {}),
    },
  };
}

function plansView(analytics: Analytics, section: string, args: ViewArgs): ViewResult {
  const month = args.month || today().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > today().slice(0, 7)) wrong(`month must be YYYY-MM and not after this one (it was "${month}").`);
  const b = analytics.budgets(month);
  const g = analytics.goals();
  const line = (l: (typeof b.lines)[number]) => ({ name: l.name, budget: l.monthly, spent: l.spent, left: l.left, percentUsed: percent(l.share), status: l.status === 'over' ? 'over' : l.status === 'pace' ? 'heading over' : l.status === 'near' ? 'nearly used' : 'within it', ...(l.projected !== null ? { projected: { monthEnd: l.projected } } : {}) });
  const goal = (x: (typeof g.goals)[number]) => ({ name: x.name, ...some('target', x.target), ...some('targetDate', x.targetDate), saved: x.current, ...some('percentReached', x.share === null ? null : percent(x.share)), goingInPerMonth: x.monthly, status: x.status.replace('-', ' '), ...(x.reach || x.neededMonthly !== null ? { projected: { ...(x.reach ? { ...some('reachedBy', x.reach.median), ...some('reachedEarly', x.reach.early), ...some('reachedLate', x.reach.late) } : {}), ...some('neededMorePerMonth', x.neededMonthly) } } : {}) });
  const monthly = { month: b.month, monthIsOver: b.complete, ...some('dataTo', b.dataTo) };
  const over = b.lines.filter((l) => l.status === 'over').length;
  const summary = [b.lines.length ? `${b.lines.length} budget${b.lines.length === 1 ? '' : 's'} in ${b.month}${over ? `, ${over} over` : ''}` : '', g.goals.length ? `${g.goals.length} goal${g.goals.length === 1 ? '' : 's'}` : ''].filter(Boolean).join('; ') || 'No budgets or goals';
  if (section === 'budgets') return { summary, href: '/spending#budgets', result: { ...monthly, ...some('note', b.note), ...rows('budgets', b.lines.map((l) => ({ ...line(l), ...some('paceBasis', l.paceBasis), ...some('usualMonth', l.suggested) })), 40, 6000), ...rows('withNoBudget', b.suggestions.map((s) => ({ name: s.name, usualMonth: s.typical })), 20, 1500) } };
  if (section === 'goals')
    return {
      summary,
      href: '/projections#goals',
      result: {
        ...some('paceFrom', g.pace),
        ...rows('goals', g.goals.map((x) => {
          const { projected, ...rest } = goal(x);
          return { ...rest, targetBasis: cut(x.targetBasis), accounts: x.accounts.map((a) => ({ name: a.name, value: a.value, counted: a.counted, goingInPerMonth: a.monthly, ...some('note', a.note && cut(a.note)) })), projected: { ...projected, ...(x.atTargetDate ? { onTargetDate: { median: x.atTargetDate.p50, low: x.atTargetDate.p10, high: x.atTargetDate.p90 } } : {}) }, ...notes(x.notes, 3) };
        }), 20),
        ...notes(g.notes),
      },
    };
  return { summary, href: b.lines.length ? '/spending#budgets' : '/projections#goals', result: { ...monthly, ...rows('budgets', b.lines.map(line), 30, 4500), ...rows('goals', g.goals.map(goal), 20, 4000), ...some('note', b.note) } };
}
