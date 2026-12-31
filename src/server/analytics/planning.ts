// Where the Planning Lab starts (docs/FORMULAS.md §23, "Where it starts"): your own figures, put into each
// engine's inputs. Nothing is worked out here that is not already elsewhere in the app; what is not
// known starts at nothing, and says so. Your accounts only: a company's never reach it (store.accounts).

import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import type { AllowancesResponse, InvestmentAccountSummary, InvestmentsResponse } from '../../shared/api';
import { AssumptionSet } from '../../shared/assumptions';
import { CategoryIndex } from '../../shared/categories';
import { addYears, maxDate, minDate, type ISODate } from '../../shared/dates';
import { findInstitution } from '../../shared/institutions';
import { PAYABLE_AGE } from '../../shared/enums';
import { fromMinor, roundMoney, toMinor } from '../../shared/money';
import { applyShareMinor } from '../../shared/ownership';
import { matchesInflation } from '../../shared/pension-increases';
import { emptyTaxInputs, PLANNING_TAX_YEARS, type Debt, type DebtInputs, type DebtKind, type DrawdownInputs, type LisaInputs, type PlanningDefaults, type TaxInputs } from '../../shared/planning';
import type { Account, Figure, Transaction } from '../../shared/schema';
import { ageOn, LISA_OVER_CAP_CHARGES, taxYear, taxYearOf, taxYearParams, type TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { dividendsOf, giftAid, otherIncomeOf, pensionTotals } from './allowances';
import type { BalanceEngine } from './balances';
import { computeBaseline, DAYS_PER_MONTH, standardPeriods, type Baseline } from './baseline';
import { Coverage, coveredIntervals, mergeIntervals, missingDays, type Interval } from './coverage';
import { debtPayment, debtRate, debtRateEnds } from './debts';
import { foreignDividends, treatyLimit, treatyRate } from './foreign-dividends';
import { figureAccount, mySumGbp } from './fx';
import { muSdFromRange } from './model';
import { accountParams, bucketOf, makeResolver, poolStats, type AccountParams } from './params';
import { assumptionsInUse } from './projections';
import { payerKey } from './sources';

/** What the defaults read that the app has worked out already (analytics/index.ts caches both). */
export interface PlanningSources {
  allowances(taxYear?: string): AllowancesResponse;
  investments(): InvestmentsResponse;
  coverage: Coverage;
}

/** The age a plan runs to until you change it: a choice, shown as one, not a life expectancy. */
const PLAN_TO_AGE = 95;

/** Spending you could not easily stop: a starting split for the runway, by category group and category. */
const ESSENTIAL_GROUPS = new Set(['housing', 'bills', 'health', 'education']);
const ESSENTIAL_CATEGORIES = new Set(['groceries', 'public-transport', 'trains', 'fuel', 'car-insurance', 'vehicle-tax', 'childcare', 'kids', 'insurance', 'tax', 'loan-repayment', 'interest-charges']);
const NOT_ESSENTIAL = new Set(['gym']);

const whole = (n: number) => Math.round(Math.max(0, n));

/** The tax year to take a year's figures from: the last one, when its documents cover its pay in full, else this one, else whichever has any pay. */
function payYear(sources: PlanningSources, on: ISODate): { label: string; startYear: number; allowances: AllowancesResponse; full: boolean } | null {
  const now = taxYearOf(on);
  const of = (startYear: number) => {
    const ty = taxYear(startYear);
    const a = sources.allowances(ty.label);
    return a.taxBand.lines.some((l) => l.kind === 'pay') ? { label: ty.label, startYear, allowances: a, full: a.taxBand.basis === 'documents' && ty.end < on } : null;
  };
  const last = of(now.startYear - 1);
  return last?.full ? last : (of(now.startYear) ?? last);
}

const and = (list: string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : (list[0] ?? ''));

function taxInputs(store: Store, sources: PlanningSources, on: ISODate): { inputs: TaxInputs; notes: string[] } {
  const now = taxYearOf(on).startYear;
  const latest = PLANNING_TAX_YEARS.at(-1)!;
  const year = (PLANNING_TAX_YEARS.find((y) => y === now) ?? (now > latest ? latest : PLANNING_TAX_YEARS[0]));
  const inputs: TaxInputs = { ...emptyTaxInputs(year), scottish: store.profile.taxRegion === 'scotland' };
  const notes: string[] = [];
  const from = payYear(sources, on);
  if (from) {
    const ty = taxYear(from.startYear);
    const pen = pensionTotals(store, ty);
    const methodOf = (accountId: string | undefined) => (accountId ? store.account(accountId)?.pension?.method : undefined);
    const own = { 'salary-sacrifice': 0, 'net-pay': 0, 'relief-at-source': 0 };
    for (const s of pen.schemes) {
      const kind = s.reliefAtSource ? 'relief-at-source' : methodOf(s.accountId) === 'salary_sacrifice' ? 'salary-sacrifice' : 'net-pay';
      own[kind] += s.reliefAtSource ? s.personalGross : s.personal;
    }
    const method = (Object.keys(own) as (keyof typeof own)[]).reduce((best, k) => (own[k] > own[best] ? k : best), 'salary-sacrifice');
    const lines = from.allowances.taxBand.lines;
    const sum = (kind: (typeof lines)[number]['kind']) => fromMinor(lines.filter((l) => l.kind === kind).reduce((s, l) => s + toMinor(l.amount), 0));
    const salary = store.profile.grossSalary;
    // Taxable pay on a document is what is left after contributions taken before tax; a salary in Settings is before them.
    inputs.pay = salary ?? fromMinor(toMinor(sum('pay')) + own['salary-sacrifice'] + own['net-pay']);
    inputs.interest = sum('interest');
    const other = otherIncomeOf(store, ty).lines;
    const otherSum = (pick: (label: string) => boolean) => fromMinor(other.filter((l) => pick(l.label)).reduce((s, l) => s + toMinor(l.amount), 0));
    inputs.property = otherSum((l) => l === 'Rent');
    const rest = otherSum((l) => l !== 'Rent');
    inputs.selfEmployment = Math.max(0, fromMinor(toMinor(sum('self-employment')) - toMinor(inputs.property) - toMinor(rest)));
    const foreign = foreignDividends(store, ty, dividendsOf(store, ty));
    inputs.foreignDividends = fromMinor(foreign.grossMinor);
    const entries = store.taxReturn(from.label)?.entries;
    // Of what the return gives, the State Pension, other pensions and taxable benefits are earned income to a student loan,
    // as on the return (taxreturn.ts); Jobseeker's Allowance and the rest are not.
    const box = (n: string) => entries?.[`TR3:${n}`]?.value;
    const pensions = entries?.['q:pensions-benefits']?.value === true ? ['8', '11', '16'].reduce((s, n) => s + (typeof box(n) === 'number' ? toMinor(box(n) as number) : 0), 0) : 0;
    inputs.pensionIncome = fromMinor(Math.min(pensions, toMinor(rest)));
    inputs.other = fromMinor(toMinor(rest) - toMinor(inputs.pensionIncome));
    inputs.foreignTax = fromMinor(foreign.taxMinor);
    // What a return would credit of it: no more than each country's treaty rate.
    const credit = foreign.rows.reduce((s, r) => s + treatyLimit(r, treatyRate(entries ?? {}, r.country).rate).allowedMinor, 0);
    inputs.foreignTaxCredit = credit < foreign.taxMinor ? fromMinor(credit) : null;
    inputs.ukDividends = Math.max(0, fromMinor(toMinor(sum('dividends')) - foreign.grossMinor));
    // One contribution of yours, however it is made: the way most of it went in.
    inputs.pension = fromMinor(own['salary-sacrifice'] + own['net-pay'] + own['relief-at-source']);
    inputs.pensionMethod = method;
    inputs.employerPension = fromMinor(pen.employer);
    inputs.giftAid = giftAid(store, ty).paid;
    const plan = entries?.['q:student-loan']?.value;
    if (plan === 'plan1' || plan === 'plan2' || plan === 'plan4' || plan === 'plan5') inputs.studentLoan = plan;
    inputs.postgraduateLoan = entries?.['q:postgraduate-loan']?.value === true;
    const pay = salary !== undefined ? 'Your pay is the salary in Settings. ' : '';
    notes.push(
      from.full
        ? `${pay}Your ${pay ? 'other income' : 'income'} and pension contributions are ${from.label}’s, the last tax year your documents cover in full, put into ${taxYear(year).label}’s rates.`
        : `${pay}Your ${pay ? 'other income' : 'income'} and pension contributions are what your data has for ${from.label}, which may not be the whole year’s: change them to a year’s.`,
    );
    if (pen.schemes.some((s) => !s.reliefAtSource && methodOf(s.accountId) === 'salary_sacrifice' && s.personal === 0 && s.employer > 0)) notes.push('Your pension statement shows what you give up by salary sacrifice as your employer’s money. Move that part to your own contribution, so the tax it saves counts.');
    if (own['relief-at-source'] > 0 && method !== 'relief-at-source') notes.push('Your pension contributions are made more than one way. They are taken together here, as the way most of them are made.');
    if (inputs.studentLoan === 'none') notes.push('Choose your student loan plan if you repay one: your data does not say which it is.');
  } else notes.push('No pay is known yet. Enter a year’s income to see what is left of it.');
  // Allowance carried into the scenario's year, oldest first.
  const carried = sources.allowances(taxYear(year).label).pension.carryForward;
  inputs.carryForward = carried.map((c) => c.unused ?? 0).slice(-inputs.carryForward.length);
  while (inputs.carryForward.length < 3) inputs.carryForward.unshift(0);
  const unknown = carried.filter((c) => c.unused === null).map((c) => c.taxYear);
  if (unknown.length) notes.push(`Unused pension allowance from ${and(unknown)} is not known, so none is carried forward from ${unknown.length === 1 ? 'it' : 'them'}.`);
  inputs.flexiblyAccessed = store.profile.pensionFlexiblyAccessedOn !== undefined && store.profile.pensionFlexiblyAccessedOn <= on;
  return { inputs, notes };
}

/** The accounts of yours a plan counts: open, in your estate, and money you could plan with. */
const planned = (store: Store) => store.accounts.filter((a) => a.status === 'open' && a.includeInNetWorth && a.type !== 'director_loan');

type Wrapper = 'cash' | 'isa' | 'lisa' | 'gia' | 'pension';
function wrapperOf(a: Account): Wrapper | null {
  const meta = ACCOUNT_TYPE_META[a.type];
  if (a.type === 'lisa') return 'lisa';
  if (meta.isa) return 'isa';
  const bucket = bucketOf(a);
  return bucket === 'pension' ? 'pension' : bucket === 'market' ? 'gia' : bucket === 'cash' ? 'cash' : null;
}

interface Position {
  params: AccountParams[];
  value: Record<Wrapper, number>;
  monthly: Record<Wrapper, number>;
  /** Investments, pensions and cash ISAs as one portfolio. */
  pool: { mu: number; sigma: number; fee: number; range?: { low: number; high: number } | undefined };
  cashRate: number;
}

function position(store: Store, engine: BalanceEngine, set: AssumptionSet, rho: number, baseline: Baseline | null, on: ISODate): Position {
  const resolver = { ...makeResolver(store, on), set, rho };
  const params = planned(store).map((a) => accountParams(store, engine, resolver, a, on));
  const wrapper = new Map(params.map((p) => [p.accountId, wrapperOf(store.account(p.accountId)!)]));
  const value = { cash: 0, isa: 0, lisa: 0, gia: 0, pension: 0 };
  const monthly = { cash: 0, isa: 0, lisa: 0, gia: 0, pension: 0 };
  for (const p of params) {
    const w = wrapper.get(p.accountId);
    if (w) value[w] += p.value;
  }
  for (const f of baseline?.wrappers ?? []) {
    const w = wrapper.get(f.accountId);
    // The plan adds a LISA's bonus itself; the employer's money and tax relief are part of a pension's figure.
    if (w) monthly[w] += w === 'pension' ? f.personal + f.external : f.personal;
  }
  if (baseline) monthly.gia += baseline.unassignedInvesting;
  const invested = poolStats(params.filter((p) => p.bucket === 'market' || p.bucket === 'pension'), rho);
  // A cash ISA is in the ISA figure, so its interest is part of what that figure earns.
  const cashIsas = params.filter((p) => p.bucket === 'cash' && wrapper.get(p.accountId) === 'isa' && p.value > 0);
  const inCash = cashIsas.reduce((s, p) => s + p.value, 0);
  const all = invested.value + inCash;
  let pool: Position['pool'];
  if (all > 0) {
    const w = invested.value / all;
    const interest = inCash > 0 ? cashIsas.reduce((s, p) => s + (p.value / inCash) * (p.interest?.value ?? 0), 0) : 0;
    const mix = (v: number) => v * w + interest * (1 - w);
    pool = { mu: mix(invested.mu), sigma: invested.sigma * w, fee: invested.fee * w, range: invested.muRange ? { low: mix(invested.muRange.low), high: mix(invested.muRange.high) } : undefined };
  } else {
    const mu = set.resolve('return.expected');
    pool = { mu: mu.value, sigma: set.resolve('return.volatility').value, fee: set.resolve('fee.fund').value + set.resolve('fee.platform').value, range: mu.range };
  }
  const cash = params.filter((p) => wrapper.get(p.accountId) === 'cash' && p.value > 0);
  const held = cash.reduce((s, p) => s + p.value, 0);
  return { params, value, monthly, pool, cashRate: held > 0 ? cash.reduce((s, p) => s + (p.value / held) * (p.interest?.value ?? 0), 0) : 0 };
}

const four = (n: number) => Number(n.toFixed(4));

export function planningDefaults(store: Store, engine: BalanceEngine, sources: PlanningSources, on: ISODate): PlanningDefaults {
  const { set, rho } = makeResolver(store, on);
  const { coverage } = sources;
  const rate = (key: string) => set.resolve(key).value;
  const dob = store.profile.dateOfBirth ?? null;
  // The last 12 months where covered, else the last 3: as the retirement outlook does.
  const [recent, year] = standardPeriods(on, coverage).map((p) => computeBaseline(store, coverage, p.from, p.to, set));
  const baseline = year!.available ? year! : recent!.available ? recent! : null;
  const now = position(store, engine, set, rho, baseline, on);
  const inv = sources.investments();
  const age = dob ? Math.min(100, Math.max(18, ageOn(dob, on))) : 40;
  const covered = baseline ? (baseline.basis.kind === 'months' ? `${baseline.basis.months.length} complete month${baseline.basis.months.length === 1 ? '' : 's'}` : `${baseline.basis.days} days`) : '';
  const pool = { expectedReturn: four(now.pool.mu), volatility: four(now.pool.sigma), fee: four(now.pool.fee) };

  // ── Drawdown ──
  const gias = inv.accounts.filter((a) => wrapperOf(store.account(a.id)!) === 'gia');
  const cost = giaCost(gias, now.value.gia);
  const giaIncome = giaYield(store, now, taxYear(taxYearOf(on).startYear - 1));
  const retireAge = Math.min(100, Math.max(age, store.profile.retirementAge));
  // A final-salary pension starts at its own scheme's age; one whose account does not say, at your retirement age.
  // One total rises one way, so only those that match inflation are added together.
  const otherPensionAge = Math.min(PAYABLE_AGE.max, Math.max(PAYABLE_AGE.min, store.profile.retirementAge));
  const { dbPensions } = inv.retirement;
  const ageless = dbPensions.filter((p) => p.payableAge === null);
  const together = ageless.filter((p) => matchesInflation(p.revaluation) && matchesInflation(p.increases));
  const schemePensions = dbPensions
    .filter((p) => !together.includes(p))
    .map((p) => ({
      name: p.name,
      annual: roundMoney(p.annual),
      age: p.payableAge ?? otherPensionAge,
      ...(p.revaluation && !matchesInflation(p.revaluation) ? { revaluation: p.revaluation } : {}),
      ...(p.increases && !matchesInflation(p.increases) ? { increases: p.increases } : {}),
    }));
  const drawdown: DrawdownInputs = {
    age,
    retireAge,
    toAge: Math.max(PLAN_TO_AGE, Math.min(110, retireAge + 1)),
    spending: baseline ? whole(baseline.monthly.spending * 12) : 0,
    cash: whole(now.value.cash),
    isa: whole(now.value.isa),
    lisa: whole(now.value.lisa),
    gia: whole(now.value.gia),
    giaCost: whole(cost.amount),
    pension: whole(now.value.pension),
    payCash: 0,
    payIsa: roundMoney(Math.max(0, now.monthly.isa)),
    payLisa: roundMoney(Math.max(0, now.monthly.lisa)),
    payGia: roundMoney(Math.max(0, now.monthly.gia)),
    payPension: roundMoney(Math.max(0, now.monthly.pension)),
    giaYield: four(giaIncome.rate),
    statePension: roundMoney(inv.retirement.statePension?.annual ?? taxYearParams(taxYearOf(on)).statePensionFullWeekly * 52),
    schemePensions,
    otherPension: fromMinor(together.reduce((s, p) => s + toMinor(p.annual), 0)),
    otherPensionAge,
    lumpSumTaken: 0,
    order: 'basic-band',
    taxFree: 'each-withdrawal',
    bands: 'inflation',
    scottish: store.profile.taxRegion === 'scotland',
    ...pool,
    returnUncertainty: four(muSdFromRange(now.pool.range)),
    cashRate: four(now.cashRate),
    inflation: rate('inflation'),
    contributionGrowth: rate('contribution.growth'),
    statePensionGrowth: rate('statePension.growth'),
  };
  const drawdownNotes = [
    ...(dob ? [] : [`Your date of birth is not in Settings, so the plan starts at ${age}. Change your age, or add it there.`]),
    baseline ? `Spending and what you pay in are your last ${covered} of data, carried on for a year.` : 'Spending and what you pay in are not known yet: they need a month of data for every account. Enter your own.',
    inv.retirement.statePension?.source === 'forecast' ? 'The State Pension is your own forecast.' : 'The State Pension is the full new one; your forecast on GOV.UK may be less.',
    ...(ageless.length ? [`${and(ageless.map((p) => p.name))} ${ageless.length === 1 ? 'is' : 'are'} counted from your retirement age. If ${ageless.length === 1 ? 'its scheme pays' : 'their schemes pay'} from another, add it to the account (Edit, “Paid from age”).`] : []),
    ...(dbPensions.some((p) => !p.revaluation || !p.increases) ? ['A final-salary pension is taken to match inflation where its account does not say how it rises. If its scheme caps that, or pays the same each year, add it to the account (Edit).'] : []),
    ...(cost.guessed ? ['What your general investment account cost is not known, so it is taken as its value today, with no gain to tax. Enter it if you know it.'] : []),
    ...(now.value.gia > 0 ? ['Dividends paid into your other accounts are not in the yield of your general investments: they may be your company’s, or on shares held elsewhere.'] : []),
    ...(giaIncome.unvalued.length ? [`${and(giaIncome.unvalued)} ${giaIncome.unvalued.length === 1 ? 'has' : 'have'} no value recorded today, so the dividends paid there are left out of the yield of your general investments.`] : []),
    ...(giaIncome.unclear ? ['A document’s dividends are left out of the yield of your general investments: it does not say they are from your general investment account, and they may be from an ISA or a pension.'] : []),
    ...(giaIncome.shared.length ? [`A document’s dividends are left out of the yield of your general investments: it does not say which of your general investment accounts they are from, and ${and(giaIncome.shared)} ${giaIncome.shared.length === 1 ? 'has' : 'have'} no value recorded today.`] : []),
    ...(giaIncome.rowless.length ? [`A document’s dividends are left out of the yield of your general investments: it does not say which of your general investment accounts they are from. The dividends on those accounts’ own rows count instead, and ${and(giaIncome.rowless)} ${giaIncome.rowless.length === 1 ? 'has' : 'have'} none in the document’s period.`] : []),
    ...new Set(giaIncome.partial.map(({ counted, missing }) => `A document’s dividends are left out of the yield of your general investments. The dividends on the rows of ${and(counted)} count instead, and ${counted.length === 1 ? 'its records' : `the records of ${and(missing)}`} cover only part of the document’s period, so the yield may be too low. Add what is missing, or change the yield.`)),
    now.value.isa + now.value.pension + now.value.gia + now.value.lisa > 0 ? 'The return, volatility and charges are your own holdings’, weighted by value: Projections lists each.' : 'You have no investments recorded, so the return, volatility and charges are the general assumptions.',
    'Homes, student loans and other debts are not in this plan.',
  ];

  // ── Lifetime ISA ──
  const lisas = inv.accounts.filter((a) => a.type === 'lisa' && (a.value ?? 0) > 0);
  const lisaValue = lisas.reduce((s, a) => s + toMinor(a.value ?? 0), 0);
  const lisaPool = lisas.length ? poolStats(now.params.filter((p) => p.type === 'lisa'), rho) : null;
  const split = lisaSplit(lisas, taxYearParams(taxYearOf(on)).lisaBonusRate);
  const cap = taxYearParams(taxYearOf(on)).lisaPropertyPriceCap;
  const lisa: LisaInputs = {
    balance: fromMinor(lisaValue),
    paidIn: fromMinor(split.own),
    bonus: fromMinor(split.bonus),
    paying: Math.min(taxYearParams(taxYearOf(on)).lisaAllowance, whole(now.monthly.lisa * 12)),
    price: cap,
    buyOn: addYears(on > LISA_OVER_CAP_CHARGES[0]!.from ? on : LISA_OVER_CAP_CHARGES[0]!.from, 1),
    age,
    ...(lisaPool && lisaPool.value > 0 ? { expectedReturn: four(lisaPool.mu), volatility: four(lisaPool.sigma), fee: four(lisaPool.fee) } : pool),
    inflation: rate('inflation'),
    priceGrowth: rate('property.growth'),
  };
  const lisaNotes = lisas.length
    ? [LISA_BASIS[split.basis], 'The price starts at the cap, and the date a year from now: change them to yours.']
    : ['You have no Lifetime ISA in your data. Enter one, or what you might pay in, to see how it would do.'];

  // ── Debts and runway ──
  const debts = debtsOf(store, engine, on);
  const cats = new CategoryIndex(store.categories);
  const recentUse = recent!.available ? recent! : baseline;
  const months = recentUse ? (recentUse.basis.kind === 'months' ? recentUse.basis.months.length : recentUse.basis.days / DAYS_PER_MONTH) : 0;
  const essential = recentUse
    ? recentUse.flows.filter((f) => f.cls === 'spending' && f.t.category && !NOT_ESSENTIAL.has(f.t.category) && (ESSENTIAL_CATEGORIES.has(f.t.category) || ESSENTIAL_GROUPS.has(cats.groupOf(f.t.category)?.id ?? f.t.category))).reduce((s, f) => s + f.minor, 0) / 100 / months
    : 0;
  // Cash you could spend at once, cash ISAs included: what the app's own runway counts (summary).
  const liquid = now.params.filter((p) => ACCOUNT_TYPE_META[p.type].access === 'now' || p.type === 'credit_card').reduce((s, p) => s + p.value, 0);
  const isas = now.params.filter((p) => p.bucket === 'market' && ACCOUNT_TYPE_META[p.type].isa && p.type !== 'lisa');
  const isaPool = isas.some((p) => p.value > 0) ? poolStats(isas, rho) : null;
  const isa = isaPool ? { mu: isaPool.mu, sigma: isaPool.sigma, fee: isaPool.fee, range: isaPool.muRange } : now.pool;
  const debt: DebtInputs = {
    debts: debts.list,
    extra: 200,
    isaReturn: four(isa.mu),
    isaLow: four(isa.range?.low ?? isa.mu),
    isaHigh: four(isa.range?.high ?? isa.mu),
    isaVolatility: four(isa.sigma),
    isaFee: four(isa.fee),
    cash: whole(liquid),
    income: recentUse ? whole(recentUse.monthly.income) : 0,
    spending: recentUse ? whole(recentUse.monthly.spending) : 0,
    essential: recentUse ? Math.min(whole(essential), whole(recentUse.monthly.spending)) : 0,
    incomeDrop: 1,
    rateRise: 0,
  };
  const debtNotes = [
    ...debts.notes,
    recentUse ? 'Cash is what you could spend at once, less what you owe on cards. Income and spending are a month’s, from your last covered months; what you could not cut is housing, bills, groceries, travel to work, childcare and insurance.' : 'Income and spending are not known yet: they need a month of data for every account. Enter your own.',
  ];

  const tax = taxInputs(store, sources, on);
  // With nothing invested, the return, volatility and charges are the general assumptions; else your holdings' own.
  const invested = now.value.isa + now.value.lisa + now.value.gia + now.value.pension > 0;
  const unheld = (has: boolean) => (has ? [] : ['return.expected', 'return.volatility', 'fee.fund', 'fee.platform']);
  return {
    on,
    dateOfBirth: dob,
    statePensionFrom: inv.retirement.statePension?.startsOn ?? null,
    inputs: { tax: tax.inputs, drawdown, lisa, debt },
    seeds: { tax: { notes: tax.notes }, drawdown: { notes: drawdownNotes }, lisa: { notes: lisaNotes }, debt: { notes: debtNotes } },
    has: { lisa: lisas.length > 0, debts: debts.list.length > 0 },
    assumptions: {
      drawdown: assumptionsInUse(set, ['inflation', 'contribution.growth', 'statePension.growth', ...unheld(invested)]),
      lisa: assumptionsInUse(set, ['inflation', 'property.growth', ...unheld(invested)]),
      debt: assumptionsInUse(set, ['mortgage.rate', ...unheld(invested)]),
    },
  };
}

/** Words in a document's figure for dividends that are not taxed, and for those of a general investment account. */
const SHELTERED_WORDING = /\b(?:[JL]?ISAs?|individual[-\s]+savings[-\s]+accounts?|SIPPs?|pensions?|tax[- ](?:free|exempt))\b/i;
const NOT_ISA_WORDING = /\b(?:non[- ]?|outside\s+(?:an?\s+|your\s+)?)(?:ISAs?|individual[-\s]+savings[-\s]+accounts?)\b/gi;
const GENERAL_WORDING = /\bGIA\b|\bgeneral (?:investment|dealing|trading|account)/i;

/**
 * Your general investment accounts a document's dividends can be from: the one it names, else those at its
 * provider. `sure`: they are certainly from those. It names the account, or you have no ISA or pension at the
 * provider, or its words say a general account. Never when it names no account and its words say an ISA or
 * a pension.
 */
function generalAccountsOf(store: Store, f: Figure): { accounts: Account[]; sure: boolean } {
  if (f.accountId) {
    const account = figureAccount(store, f);
    return { accounts: account ? [account] : [], sure: true };
  }
  const key = payerKey(f.payer);
  // One of yours by its whole name, else one in the catalogue, whose name need only be in it.
  const at = (id: string | undefined) => (id ? store.accounts.filter((a) => a.institutionId === id) : []);
  const named = at(key ? store.institutions.find((i) => payerKey(i.name) === key)?.id : undefined);
  const there = named.length ? named : at(findInstitution(f.payer)?.id);
  const accounts = there.filter((a) => a.type === 'gia');
  const said = `${f.label} ${f.notes ?? ''}`;
  const words = said.replace(NOT_ISA_WORDING, ' ');
  if (SHELTERED_WORDING.test(words)) return { accounts, sure: false };
  if (words !== said || GENERAL_WORDING.test(words)) return { accounts, sure: true };
  return { accounts, sure: !there.some((a) => ACCOUNT_TYPE_META[a.type].isa || ACCOUNT_TYPE_META[a.type].pension) };
}

/**
 * What your general investment accounts paid in dividends in a tax year, as a share of their value today
 * (0 to 20%): on their own rows, or on a document certainly about them, wherever the money went. Others (your
 * own company's, say) are not a yield on what these accounts hold. An account with no value is in neither
 * part of the sum. A document about several of them counts towards them all, when each has a value. When their
 * own rows in its period show dividends, those count instead of it, for one account or several. `unvalued`:
 * the names of those that paid some; `unclear`: a document's were left out, since they may be an ISA's or a
 * pension's; `shared`: the names of those with no value that a document left out may be about; `rowless`: the
 * names of those with no such rows, when another's rows count instead of a document about them all; `partial`:
 * the accounts whose rows count instead of a document for more than they come to, and those of them whose
 * records cover only part of its period.
 */
function giaYield(store: Store, now: Position, ty: TaxYear): { rate: number; unvalued: string[]; unclear: boolean; shared: string[]; rowless: string[]; partial: { counted: string[]; missing: string[] }[] } {
  const gias = new Map(now.params.flatMap((p) => (wrapperOf(store.account(p.accountId)!) === 'gia' ? [[p.accountId, p.value] as const] : [])));
  const paid = new Map<string, number>();
  const add = (id: string | undefined, minor: number) => {
    if (id !== undefined && gias.has(id)) paid.set(id, (paid.get(id) ?? 0) + minor);
  };
  let unclear = false;
  let together = 0;
  const shared = new Set<string>();
  const rowless = new Set<string>();
  const { lines, counted, held } = dividendsOf(store, ty);
  /** The days a document is for, when it is for a period; else the whole year. */
  const spans = (f: Figure) => Boolean(f.periodStart && f.periodEnd && f.periodStart < f.periodEnd);
  const daysOf = (f: Figure): Interval => (spans(f) ? { from: f.periodStart!, to: f.periodEnd! } : { from: ty.start, to: ty.end });
  const rowsIn = ({ from, to }: Interval) => [...counted.flatMap((c) => (c.document ? [] : c.rows)), ...[...held.values()].flat()].filter((t) => t.date >= from && t.date <= to);
  /** Documents left out for the rows of these accounts, and the days of each account that a document counted for it gives. */
  const skipped: { accounts: Account[]; days: Interval; minor: number }[] = [];
  const stated = new Map<string, Interval[]>();
  const countedFor = (accounts: readonly Account[], f: Figure) => {
    if (f.amount > 0 && (spans(f) || !(f.periodEnd ?? f.date))) for (const a of accounts) stated.set(a.id, [...(stated.get(a.id) ?? []), daysOf(f)]);
  };
  /**
   * Those of the accounts whose own rows show dividends a document covers: in its period, else the year. None for
   * a voucher, of one payment, for one that stands for its rows already, or for an adjustment that takes some back.
   */
  const withRows = (f: Figure, accounts: readonly Account[], standsFor: readonly Transaction[]): Account[] => {
    if (standsFor.length || f.amount < 0 || (!spans(f) && (f.periodEnd ?? f.date))) return [];
    const rows = rowsIn(daysOf(f));
    return accounts.filter((a) => rows.some((t) => t.accountId === a.id));
  };
  // Each line has what it rests on beside it, in the same order.
  lines.forEach((l, i) => {
    const document = counted[i]?.document;
    if (!document) return add(l.accountId, toMinor(l.amount));
    const { accounts, sure } = generalAccountsOf(store, document);
    // Rows of another general account it was matched to (at a provider whose name is in this one's) are that account's own.
    const rows = held.get(document) ?? [];
    const elsewhere = rows.filter((t) => gias.has(t.accountId) && !accounts.some((a) => a.id === t.accountId));
    const addRows = (list: readonly Transaction[]) => {
      for (const id of new Set(list.map((t) => t.accountId))) add(id, mySumGbp(store, list.filter((t) => t.accountId === id)));
    };
    addRows(elsewhere);
    const standsFor = rows.filter((t) => !elsewhere.includes(t));
    const [account, ...others] = accounts;
    if (sure && account && !others.length && gias.has(account.id)) {
      if (withRows(document, accounts, standsFor).length) {
        // One with no value is not in the yield, which its own note says.
        if (gias.get(account.id)! > 0) skipped.push({ accounts, days: daysOf(document), minor: toMinor(l.amount) });
      } else {
        add(account.id, toMinor(l.amount));
        countedFor(accounts, document);
      }
      return;
    }
    const without = accounts.filter((a) => !((gias.get(a.id) ?? 0) > 0));
    if (sure && others.length && !without.length) {
      const having = withRows(document, accounts, standsFor);
      if (!having.length) {
        together += toMinor(l.amount);
        countedFor(accounts, document);
      } else if (having.length === accounts.length) skipped.push({ accounts, days: daysOf(document), minor: toMinor(l.amount) });
      else for (const a of accounts) if (!having.includes(a)) rowless.add(a.name);
      return;
    }
    // Else only what the accounts' own rows show of it.
    const own = standsFor.filter((t) => gias.has(t.accountId));
    addRows(own);
    if (own.length || !accounts.some((a) => gias.has(a.id))) return;
    if (sure) for (const a of without) shared.add(a.name);
    else unclear = true;
  });
  // Rows that come to the document's amount leave none of it out, whatever days the records cover. Only its days
  // in the year matter: none outside it is in these dividends.
  const partial = skipped.flatMap(({ accounts, days, minor }) => {
    if (mySumGbp(store, rowsIn(days).filter((t) => accounts.some((a) => a.id === t.accountId))) >= minor) return [];
    const [from, to] = [maxDate(days.from, ty.start)!, minDate(days.to, ty.end)!];
    const missing = accounts.filter((a) => missingDays(store, a, from, to, mergeIntervals([...coveredIntervals(store, a), ...(stated.get(a.id) ?? [])])).length);
    return missing.length ? [{ counted: accounts.map((a) => a.name), missing: missing.map((a) => a.name) }] : [];
  });
  const valued = [...gias].filter(([, value]) => value > 0);
  const value = valued.reduce((s, [, v]) => s + v, 0);
  const dividends = fromMinor(valued.reduce((s, [id]) => s + (paid.get(id) ?? 0), together));
  return {
    rate: value > 0 ? Math.max(0, Math.min(0.2, dividends / value)) : 0,
    unvalued: [...paid].filter(([id, minor]) => minor !== 0 && !(gias.get(id)! > 0)).map(([id]) => store.account(id)!.name),
    unclear,
    shared: [...shared],
    rowless: [...rowless],
    partial,
  };
}

/** What a GIA's holdings cost: paid in where that is known, else its value (no gain). */
function giaCost(accounts: readonly InvestmentAccountSummary[], value: number): { amount: number; guessed: boolean } {
  let amount = 0;
  let guessed = false;
  for (const a of accounts) {
    if (a.contributions !== null) amount += a.contributions;
    else if (a.value) {
      amount += a.value;
      guessed = true;
    }
  }
  return { amount: Math.min(amount, value), guessed };
}

const LISA_BASIS = {
  records: 'What it is worth, what you paid in and the bonuses are from your Lifetime ISA’s records.',
  split: 'Your records do not say how much of what went in was the bonus (a transfer from another provider has both), so it is split as the rules give it: a bonus of a quarter of what you paid.',
  unknown: 'What you paid in is not known, so all of it is taken as payments and their bonus, with no growth. Enter it if you know it.',
} as const;

/**
 * Your own payments into LISAs and the bonuses on them, in pence. A provider's total is your payments, with
 * the bonus given apart; one added up from rows has both. Recorded bonuses well short of the bonus rate
 * on the rest mean some came inside a transfer: then the whole is split by the rate.
 */
function lisaSplit(lisas: readonly InvestmentAccountSummary[], bonusRate: number): { own: number; bonus: number; basis: keyof typeof LISA_BASIS } {
  let [own, bonus] = [0, 0];
  let basis: keyof typeof LISA_BASIS = 'records';
  const byRate = (total: number) => {
    const mine = Math.round(total / (1 + bonusRate));
    own += mine;
    bonus += total - mine;
  };
  for (const a of lisas) {
    if (a.contributions === null) {
      byRate(toMinor(a.value ?? 0));
      basis = 'unknown';
      continue;
    }
    const recorded = toMinor(a.lisa?.bonusToDate ?? 0);
    const paid = toMinor(a.contributions) - (a.contributionsSource === 'provider' ? 0 : recorded);
    if (recorded >= paid * bonusRate * 0.8) {
      own += paid;
      bonus += recorded;
    } else {
      byRate(paid + recorded);
      if (basis === 'records') basis = 'split';
    }
  }
  return { own, bonus, basis };
}

const KIND: Partial<Record<Account['type'], DebtKind>> = { mortgage: 'mortgage', credit_card: 'credit-card', loan: 'loan' };

/** Your debts as the comparator takes them: mortgages, loans, and cards you owe on. Student loans are left out. */
function debtsOf(store: Store, engine: BalanceEngine, on: ISODate): { list: Debt[]; notes: string[] } {
  const resolver = makeResolver(store, on);
  const list: Debt[] = [];
  const notes: string[] = [];
  for (const a of planned(store)) {
    const kind = KIND[a.type];
    const owed = -(engine.balanceOn(a.id, on)?.gbp ?? 0);
    if (!kind || owed <= 0) continue;
    const rate = debtRate(store, resolver, a, on);
    const ends = debtRateEnds(store, a, on);
    const paid = debtPayment(store, a, on);
    const rawMinimum = store.terms(a.id).findLast((t) => t.asOf <= on && t.minimumPayment !== undefined)?.minimumPayment;
    const minimum = rawMinimum === undefined ? undefined : fromMinor(applyShareMinor(toMinor(rawMinimum), a));
    const r = rate?.value ?? 0;
    // What you usually pay, else a card's minimum. Neither is not nothing: the page asks for it.
    const payment = paid?.monthly ?? minimum ?? null;
    list.push({ name: a.name, kind, balance: roundMoney(owed), rate: four(r), payment: payment === null ? null : roundMoney(payment), ercRate: 0, ercFree: kind === 'mortgage' ? MORTGAGE_FREE_OVERPAYMENT : 0, ...(kind === 'mortgage' && ends ? { ercUntil: ends } : {}) });
    if (!rate) notes.push(`No document gives ${a.name}’s interest rate: enter it.`);
    else if (rate.source === 'fallback') notes.push(`${a.name}’s rate is the fallback for a mortgage: enter yours.`);
    if (payment === null) notes.push(`What you pay a month on ${a.name} is not recorded: enter it.`);
  }
  if (list.some((d) => d.kind === 'credit-card')) notes.push('A card you pay off in full each month costs no interest: take it out, or set its rate to nothing.');
  if (list.some((d) => d.kind === 'mortgage')) notes.push(`Early repayment charges are not in your documents, so none is counted. Your mortgage offer has yours; many let you overpay ${formatShare(MORTGAGE_FREE_OVERPAYMENT)} a year without one.`);
  if (store.accounts.some((a) => a.type === 'student_loan' && a.status === 'open')) notes.push('Student loans are left out: you repay a share of your pay, not of what you owe, and what is left is written off.');
  return { list, notes };
}

/** What many lenders let you overpay each year before a charge: where the field starts, for you to check against your own offer. */
const MORTGAGE_FREE_OVERPAYMENT = 0.1;
const formatShare = (v: number) => `${Math.round(v * 100)}%`;
