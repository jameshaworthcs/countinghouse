// Planning Lab, tax (docs/FORMULAS.md §23, "Tax and taper"): a year's tax on figures you choose, over
// the same liability a Self Assessment return is worked out with (taxcalc.ts), with what payroll takes
// (National Insurance), what goes into a pension and the annual allowance it uses.
//
// Pure: every band, rate and limit is the tax year's (uk.ts). What is worked out here that no table
// holds is the marginal rate, by measuring it: the change in what you keep over the change in pay.

import { fromMinor, toMinor } from '../money';
import { employeeNi, employeeNiAtMainRate } from '../paye';
import { computeTax, type StudentLoanPlan, type TaxCalcResult } from '../taxcalc';
import { CHILD_BENEFIT_RATES, childBenefitWeeks, grossUpReliefAtSource, pensionAnnualAllowance, pensionCarryForward, PENSION_CARRY_FORWARD_YEARS, TAX_YEAR_PARAMS, taxYear, taxYearParams, type TaxYear, type TaxYearParams } from '../uk';
import { diffDays } from '../dates';

/** The tax years the lab compares: the ones the tables hold rates for from last year's on. */
export const PLANNING_TAX_YEARS = [2025, 2026, 2027] as const;
export type PlanningTaxYear = (typeof PLANNING_TAX_YEARS)[number];

/** How your own pension contribution is made: which decides whether it saves income tax, and National Insurance too. */
export const PENSION_METHODS = ['salary-sacrifice', 'net-pay', 'relief-at-source'] as const;
export type PensionMethod = (typeof PENSION_METHODS)[number];

export const STUDENT_LOAN_CHOICES = ['none', 'plan1', 'plan2', 'plan4', 'plan5'] as const;
export type StudentLoanChoice = (typeof STUDENT_LOAN_CHOICES)[number];

/** A year's income and choices, in pounds a year. Nothing here is negative. */
export interface TaxInputs {
  taxYear: PlanningTaxYear;
  scottish: boolean;
  /** Gross pay before any pension contribution. */
  pay: number;
  interest: number;
  ukDividends: number;
  foreignDividends: number;
  /** All the foreign tax taken off them, so never received. */
  foreignTax: number;
  /** What of it UK tax gives credit for (at most the treaty rate): the rest waits to be reclaimed abroad. Null: all of it. */
  foreignTaxCredit: number | null;
  /** Rent less its costs. */
  property: number;
  /** Trading profit. */
  selfEmployment: number;
  /** Pensions received: no National Insurance on them, and earned income to a student loan. */
  pensionIncome: number;
  /** Other taxable income: no National Insurance on it, and unearned to a student loan. */
  other: number;
  /** Your own contribution, as it reaches the pension (gross). */
  pension: number;
  pensionMethod: PensionMethod;
  employerPension: number;
  /** What you give, before the charity reclaims basic-rate tax. */
  giftAid: number;
  studentLoan: StudentLoanChoice;
  postgraduateLoan: boolean;
  /** Children Child Benefit is claimed for, with your income the higher of the two parents'. */
  children: number;
  /** Unused pension annual allowance of the 3 years before, oldest first. */
  carryForward: number[];
  /** What is known to be left of the other years a plan here can use, by first calendar year: kept for when it is for a year that uses them. */
  otherCarryForward?: Record<number, number>;
  /** Flexible income already taken from a pension: the money purchase annual allowance applies. */
  flexiblyAccessed: boolean;
}

export const emptyTaxInputs = (year: PlanningTaxYear): TaxInputs => ({
  taxYear: year,
  scottish: false,
  pay: 0,
  interest: 0,
  ukDividends: 0,
  foreignDividends: 0,
  foreignTax: 0,
  foreignTaxCredit: null,
  property: 0,
  selfEmployment: 0,
  pensionIncome: 0,
  other: 0,
  pension: 0,
  pensionMethod: 'salary-sacrifice',
  employerPension: 0,
  giftAid: 0,
  studentLoan: 'none',
  postgraduateLoan: false,
  children: 0,
  carryForward: Array.from({ length: PENSION_CARRY_FORWARD_YEARS }, () => 0),
  flexiblyAccessed: false,
});

/** Every tax year some plan can carry unused allowance from, by first calendar year. */
export const CARRY_YEARS: readonly number[] = Array.from({ length: PLANNING_TAX_YEARS.at(-1)! - PLANNING_TAX_YEARS[0] + PENSION_CARRY_FORWARD_YEARS }, (_, n) => PLANNING_TAX_YEARS[0] - PENSION_CARRY_FORWARD_YEARS + n);

/** What a scenario says was left unused in a tax year (by its first calendar year); undefined when it says nothing of it. */
const leftIn = (i: TaxInputs, year: number): number | undefined => i.carryForward[year - i.taxYear + i.carryForward.length] ?? i.otherCarryForward?.[year];

/** Whether what a scenario starts from says how much allowance was left unused in an earlier tax year. */
export const carryKnown = (from: TaxInputs, year: number): boolean => leftIn(from, year) !== undefined;

/** A scenario with `left` for the years its own tax year does not use. Nothing left is kept only where `start` has some. */
export function withOtherCarry({ otherCarryForward: _was, ...i }: TaxInputs, left: (year: number) => number, start: TaxInputs): TaxInputs {
  const others = CARRY_YEARS.filter((y) => (y < i.taxYear - i.carryForward.length || y >= i.taxYear) && (left(y) || leftIn(start, y)));
  return others.length ? { ...i, otherCarryForward: Object.fromEntries(others.map((y) => [y, left(y)])) } : i;
}

/**
 * A scenario in another tax year, with each earlier year's unused pension allowance still that year's: the
 * three years before the new one are not the three before the old. An amount the new year does not use is kept
 * for one that does. A year the scenario says nothing of comes from `start`, what it started from, else it is
 * not known and is nothing.
 */
export function inTaxYear(i: TaxInputs, taxYear: PlanningTaxYear, start: TaxInputs): TaxInputs {
  if (taxYear === i.taxYear) return i;
  const left = (year: number) => leftIn(i, year) ?? leftIn(start, year) ?? 0;
  return withOtherCarry({ ...i, taxYear, carryForward: i.carryForward.map((_, n, all) => left(taxYear - all.length + n)) }, left, start);
}

export { CHILD_BENEFIT_RATES };

/** Child Benefit for a tax year's weeks (those whose Monday falls in it), for a number of children. */
export function childBenefitFor(ty: TaxYear, children: number): number {
  const n = Math.max(0, Math.floor(children));
  if (!n) return 0;
  const row = CHILD_BENEFIT_RATES.findLast((r) => r.from <= ty.startYear) ?? CHILD_BENEFIT_RATES[0]!;
  const { from, to } = childBenefitWeeks(ty);
  const weeks = diffDays(from, to) / 7 + 1;
  return fromMinor((toMinor(row.eldest) + toMinor(row.other) * (n - 1)) * weeks);
}

export interface PensionYear {
  /** Yours and the employer's together: what reaches the pension, and what uses the allowance. */
  paidIn: number;
  thresholdIncome: number;
  adjustedIncome: number;
  /** The year's own allowance, after any taper (or the money purchase allowance). */
  allowance: number;
  tapered: boolean;
  /** Unused allowance carried into the year, and what of it the year uses. */
  carriedIn: number;
  carriedUsed: number;
  /** What could still go in without a charge. */
  remaining: number;
  /** Paid in over every allowance, and the annual allowance charge on it. */
  excess: number;
  charge: number;
}

export interface TaxOutcome {
  inputs: TaxInputs;
  year: TaxYear;
  calc: TaxCalcResult;
  /** Pay after a salary sacrifice (what National Insurance is on), and after net-pay contributions too (what tax is on). */
  cashPay: number;
  taxablePay: number;
  /** Income tax by the income it is on, before tax reducers. */
  tax: { pay: number; property: number; savings: number; dividends: number };
  /** Foreign tax credit (taken off) and any Gift Aid tax to make up (added). */
  adjustments: number;
  incomeTax: number;
  employeeNi: number;
  /** On profits, no more than the year's maximum beside `employeeNi`: under `calc.class4` when that holds it down. */
  class4: number;
  studentLoan: number;
  childBenefit: number;
  hicbc: number;
  /** The personal allowance left, and what the taper took. */
  personalAllowance: number;
  allowanceLost: number;
  pension: PensionYear;
  /** Your own contribution could not all be made (more than your pay). */
  pensionLimited: boolean;
  /** Basic-rate tax the provider claims and adds to a relief-at-source contribution, on what of it counts. */
  reliefAdded: number;
  /** Everything taken: income tax, National Insurance, student loan, Child Benefit clawed back, pension charge. */
  deductions: number;
  /** What reaches you in the year, Child Benefit included, after your pension contributions and gifts. */
  takeHome: number;
  /** Take-home and what went into the pension. */
  retained: number;
}

const clamp0 = (n: number) => Math.max(0, n);
/** Tax at a rate on pence, rounded down to the penny, as taxcalc.ts does. */
const at = (pence: number, rate: number) => Math.floor(pence * rate + 1e-6);
const pence = (n: number) => clamp0(toMinor(Number.isFinite(n) ? n : 0));

/** Income tax by kind of income. Before 2027/28 property income has no rates of its own: it is the top of the pay it is taxed with. */
function taxByKind(calc: TaxCalcResult, propertyMinor: number, otherMinor: number): TaxOutcome['tax'] {
  const of = (prefix: string) => calc.lines.filter((l) => l.id.startsWith(prefix)).reduce((s, l) => s + toMinor(l.tax ?? 0), 0);
  const savings = of('savings-');
  const dividends = of('dividends-');
  const ownRates = of('property-');
  const pay = of('non-savings-');
  let property = ownRates;
  if (!calc.lines.some((l) => l.id.startsWith('property-'))) {
    // The allowance is against the other income first, so property keeps only what is left of it.
    let left = clamp0(propertyMinor - clamp0(toMinor(calc.allowanceUsed.nonSavings) - otherMinor));
    for (const l of calc.lines.filter((x) => x.id.startsWith('non-savings-')).reverse()) {
      if (left <= 0) break;
      const amount = toMinor(l.amount);
      const take = Math.min(left, amount);
      property += take === amount ? toMinor(l.tax ?? 0) : at(take, l.rate ?? 0);
      left -= take;
    }
    return { pay: fromMinor(pay - property), property: fromMinor(property), savings: fromMinor(savings), dividends: fromMinor(dividends) };
  }
  return { pay: fromMinor(pay), property: fromMinor(property), savings: fromMinor(savings), dividends: fromMinor(dividends) };
}

/**
 * The annual allowance charge (FA 2004 s227): the excess taxed as the top slice of the year's income, at
 * the rates pay has (Scottish ones for a Scottish taxpayer), above what is already taxed.
 */
function allowanceCharge(excess: number, calc: TaxCalcResult, p: TaxYearParams, scottish: boolean): number {
  if (excess <= 0) return 0;
  const ext = toMinor(calc.bandExtension);
  const bands =
    scottish && p.scottishBands
      ? p.scottishBands.map((b, i) => ({ rate: b.rate, upTo: b.upTo === null ? Infinity : toMinor(b.upTo) + (i === 0 ? 0 : ext) }))
      : [
          { rate: p.incomeTaxRates.basic, upTo: toMinor(calc.basicRateLimit) },
          { rate: p.incomeTaxRates.higher, upTo: toMinor(calc.higherRateLimit) },
          { rate: p.incomeTaxRates.additional, upTo: Infinity },
        ];
  let pos = toMinor(calc.taxableIncome);
  let left = excess;
  let charge = 0;
  for (const b of bands) {
    if (left <= 0) break;
    const take = Math.min(left, clamp0(b.upTo - pos));
    charge += at(take, b.rate);
    pos += take;
    left -= take;
  }
  return charge;
}

/**
 * Class 4 on a year's profits beside Class 1 on pay, in pence: never more than the year's maximum (Social
 * Security (Contributions) Regulations 2001 reg 100). What Class 1 at its main rate leaves of the main
 * rate on a whole band of profits is the most Class 4 at that rate; the rest of the band is at the upper rate.
 */
function class4Beside(profit: number, class1AtMain: number, charged: number, p: TaxYearParams): number {
  if (!p.class4 || class1AtMain <= 0) return charged;
  const [lower, upper] = [toMinor(p.class4.lowerProfitsLimit), toMinor(p.class4.upperProfitsLimit)];
  const { mainRate, upperRate } = p.class4;
  const most = clamp0((upper - lower) * mainRate - class1AtMain);
  const rest = clamp0(clamp0(Math.min(profit, upper) - lower) - most / mainRate);
  return Math.min(charged, at(most + rest * upperRate + clamp0(profit - upper) * upperRate, 1));
}

/** One year's tax and what is left of it, for a set of inputs. */
export const taxOutcome = (i: TaxInputs): TaxOutcome => outcomeOf(i, false);

/** `hicbcBeforeRounding`: for the marginal rates only (taxcalc.ts), never a figure shown as due. */
function outcomeOf(i: TaxInputs, hicbcBeforeRounding: boolean): TaxOutcome {
  const ty = taxYear(i.taxYear);
  const p = taxYearParams(ty);
  const scottish = i.scottish && p.scottishBands !== null;
  const pay = pence(i.pay);
  const asked = pence(i.pension);
  // Taken from pay, it cannot be more than the pay.
  const own = i.pensionMethod === 'relief-at-source' ? asked : Math.min(asked, pay);
  const sacrificed = i.pensionMethod === 'salary-sacrifice' ? own : 0;
  const netPay = i.pensionMethod === 'net-pay' ? own : 0;
  const atSource = i.pensionMethod === 'relief-at-source' ? own : 0;
  const cashPay = pay - sacrificed;
  const taxablePay = cashPay - netPay;
  const [interest, ukDiv, foreignDiv, property, profit, pensions, other] = [pence(i.interest), pence(i.ukDividends), pence(i.foreignDividends), pence(i.property), pence(i.selfEmployment), pence(i.pensionIncome), pence(i.other)];
  const foreignTax = Math.min(pence(i.foreignTax), foreignDiv);
  const foreignCredit = i.foreignTaxCredit === null ? foreignTax : Math.min(pence(i.foreignTaxCredit), foreignTax);
  const gift = pence(i.giftAid);
  const childBenefit = childBenefitFor(ty, i.children);
  // Payroll takes a student loan on the pay National Insurance is on, which only a sacrifice lowers. A return
  // counts pensions too, and unearned income in full once it is over its limit, and takes off contributions with
  // relief on it (HMRC's stage 27), but gives back nothing payroll took: so the loan is on whichever of the two incomes is more.
  const unearned = interest + ukDiv + foreignDiv + property + other;
  const onReturn = taxablePay + profit + pensions + (p.studentLoan && unearned > toMinor(p.studentLoan.unearnedIncomeLimit) ? unearned : 0) - Math.ceil(atSource / 100) * 100;
  const loanIncome = Math.max(cashPay, onReturn);
  const plans: StudentLoanPlan[] = [...(i.studentLoan === 'none' ? [] : [i.studentLoan]), ...(i.postgraduateLoan ? (['postgraduate'] as const) : [])];

  const calc = computeTax({
    ty,
    scottish,
    nonSavings: { employment: fromMinor(taxablePay), selfEmployment: fromMinor(profit), property: fromMinor(property), pensions: fromMinor(pensions), other: fromMinor(other) },
    savings: fromMinor(interest),
    dividends: fromMinor(ukDiv + foreignDiv),
    ...(foreignCredit > 0 ? { foreignDividends: [{ label: 'Foreign dividends', amount: fromMinor(foreignDiv), taxTaken: fromMinor(foreignCredit) }] } : {}),
    bandExtension: { reliefAtSource: fromMinor(atSource), giftAid: gift > 0 ? grossUpReliefAtSource(fromMinor(gift), ty) : 0 },
    ...(childBenefit > 0 ? { childBenefit, hicbcBeforeRounding } : {}),
    ...(plans.length ? { studentLoan: { plans, deductedByEmployers: 0, earned: fromMinor(loanIncome), unearned: 0, deductions: 0 } } : {}),
  });

  // National Insurance on twelve equal months.
  const monthlyPay = fromMinor(Math.round(cashPay / 12));
  const ni = toMinor(employeeNi(monthlyPay, ty.start) ?? 0) * 12;
  const class4 = class4Beside(profit, toMinor(employeeNiAtMainRate(monthlyPay, ty.start) ?? 0) * 12, toMinor(calc.class4), p);

  const employer = pence(i.employerPension);
  const paidIn = own + employer;
  const total = toMinor(calc.totalIncome);
  // Only what has relief at source comes off threshold income (FA 2004 s228ZA(5)), and relief stops at the
  // higher of £3,600 and earnings (s190). All that is paid in still uses the allowance (HMRC, PTM053200).
  const relieved = atSource - toMinor(calc.reliefAtSourceOverCap);
  const threshold = clamp0(total - relieved + sacrificed);
  const adjusted = total + netPay + sacrificed + employer;
  const tapered = toMinor(pensionAnnualAllowance(ty, { threshold: fromMinor(threshold), adjusted: fromMinor(adjusted) }));
  const allowance = i.flexiblyAccessed ? Math.min(tapered, toMinor(p.moneyPurchaseAnnualAllowance)) : tapered;
  const earlier = i.flexiblyAccessed ? [] : i.carryForward.slice(-PENSION_CARRY_FORWARD_YEARS).map((c, n, all) => ({ startYear: ty.startYear - all.length + n, allowance: pence(c), used: 0 }));
  const ledger = pensionCarryForward([...earlier, { startYear: ty.startYear, allowance, used: paidIn }]);
  const mine = ledger.at(-1)!;
  const carriedIn = earlier.reduce((s, y) => s + y.allowance, 0);
  const carriedUsed = mine.drew.reduce((s, d) => s + d.amount, 0);
  const charge = allowanceCharge(mine.uncovered, calc, p, scottish);

  const relief = at(relieved, p.reliefAtSourceRate);
  const byKind = taxByKind(calc, property, taxablePay + profit + pensions + other);
  const incomeTax = toMinor(calc.incomeTaxDue);
  const adjustments = incomeTax - toMinor(byKind.pay) - toMinor(byKind.property) - toMinor(byKind.savings) - toMinor(byKind.dividends);
  const loan = toMinor(calc.studentLoan?.due ?? 0);
  const deductions = incomeTax + ni + class4 + loan + toMinor(calc.hicbc) + charge;
  const received = taxablePay + interest + ukDiv + foreignDiv - foreignTax + property + profit + pensions + other + toMinor(childBenefit);
  const takeHome = received - (atSource - relief) - gift - deductions;

  return {
    inputs: i,
    year: ty,
    calc,
    cashPay: fromMinor(cashPay),
    taxablePay: fromMinor(taxablePay),
    tax: byKind,
    adjustments: fromMinor(adjustments),
    incomeTax: calc.incomeTaxDue,
    employeeNi: fromMinor(ni),
    class4: fromMinor(class4),
    studentLoan: fromMinor(loan),
    childBenefit,
    hicbc: calc.hicbc,
    personalAllowance: calc.personalAllowance,
    allowanceLost: fromMinor(toMinor(calc.personalAllowanceStandard) - toMinor(calc.personalAllowance)),
    pension: {
      paidIn: fromMinor(paidIn),
      thresholdIncome: fromMinor(threshold),
      adjustedIncome: fromMinor(adjusted),
      allowance: fromMinor(allowance),
      tapered: tapered < toMinor(p.pensionAnnualAllowance),
      carriedIn: fromMinor(carriedIn),
      carriedUsed: fromMinor(carriedUsed),
      remaining: fromMinor((mine.unused ?? 0) + carriedIn - carriedUsed),
      excess: fromMinor(mine.uncovered),
      charge: fromMinor(charge),
    },
    pensionLimited: own < asked,
    reliefAdded: fromMinor(relief),
    deductions: fromMinor(deductions),
    takeHome: fromMinor(takeHome),
    retained: fromMinor(takeHome + paidIn),
  };
}

// ─── Marginal rates ──────────────────────────────────────────────────────────────────────────────

/** What a pound more loses, by what takes it. Rates as decimals. */
export interface RateParts {
  incomeTax: number;
  ni: number;
  studentLoan: number;
  hicbc: number;
  pensionCharge: number;
  /** Basic-rate relief the provider adds to a relief-at-source contribution. It is saved, not taken: nothing along the pay axis. */
  relief: number;
}
const RATE_PARTS = ['incomeTax', 'ni', 'studentLoan', 'hicbc', 'pensionCharge', 'relief'] as const;

export interface RateZone {
  from: number;
  to: number;
  /** Of each pound more in the zone: what is lost (pay), or what is saved (a pension contribution). */
  rate: number;
  parts: RateParts;
  /** The personal allowance is being withdrawn in this zone. */
  taper: boolean;
}

/**
 * An amount that comes all at once at a point on the axis, whatever the size of the step over it: a savings
 * allowance that falls from £1,000 to £500, or a pension allowance that starts to taper. It is a sum, not a
 * rate, so it is in no zone's rate.
 */
export interface RateStep {
  at: number;
  /** Lost by passing it (pay), or saved (a pension contribution). */
  amount: number;
  part: keyof RateParts;
}

export interface RateSweep {
  zones: RateZone[];
  steps: RateStep[];
}

export type SweepAxis = 'pay' | 'pension';

/**
 * What each £1 a year more of an axis changes, without the whole-pound roundings that would jitter a rate. The
 * Child Benefit charge is in the UK tax a foreign tax credit is held to, so its roundings would be in income tax too.
 */
type Smooth = Record<keyof RateParts | 'allowance', number>;

function smoothed(i: TaxInputs): Smooth {
  const o = outcomeOf(i, true);
  const p = taxYearParams(o.year);
  const span = p.hicbc.fullAt - p.hicbc.threshold;
  const share = Math.min(1, Math.max(0, (o.calc.adjustedNetIncome - p.hicbc.threshold) / span));
  return {
    incomeTax: o.incomeTax,
    ni: o.employeeNi + o.class4,
    studentLoan: (o.calc.studentLoan?.lines ?? []).reduce((s, l) => s + l.amount * (l.rate ?? 0), 0),
    hicbc: o.childBenefit * share,
    pensionCharge: o.pension.charge,
    relief: -o.reliefAdded,
    allowance: o.personalAllowance,
  };
}

/**
 * The sweep looks only at multiples of £12: twelve equal months of pay, and whole pairs of pounds for the
 * allowance tapers, so between two thresholds every deduction is a straight line to the penny.
 */
const LATTICE = 12;
const CELL = 420 * LATTICE;
/** Past this no threshold is looked for one by one: each stretch is twice the last, so any axis has few of them. */
const CELLS_TO = 80 * CELL;
/** Pennies a deduction may be off a straight line by rounding. */
const PENNIES = 0.03;
/** Two rates this close are one. */
const SAME_RATE = 0.0015;
/** More than any rate takes of one pound: a change this big over a pound has an amount taken at once in it. */
const AT_ONCE = 2;

interface SweepPoint {
  x: number;
  v: Smooth;
}
/** A stretch of the axis where one deduction is a straight line, with its value at each end. */
interface Run {
  from: number;
  to: number;
  start: number;
  end: number;
}
const slopeOf = (r: Run) => (r.end - r.start) / (r.to - r.from);

/** Points along the axis with every deduction straight between each and the next, but across single steps of the lattice. */
function sweepPoints(evaluate: (x: number) => SweepPoint, end: number): SweepPoint[] {
  // Past the end by a stretch, so a threshold in the last step has a line after it as well as before.
  const last = (Math.ceil(end / LATTICE) + 3) * LATTICE;
  const out = [evaluate(0)];
  const straight = (a: SweepPoint, m: SweepPoint, b: SweepPoint) => {
    const share = (m.x - a.x) / (b.x - a.x);
    return (Object.keys(m.v) as (keyof Smooth)[]).every((k) => Math.abs(a.v[k] + (b.v[k] - a.v[k]) * share - m.v[k]) <= PENNIES);
  };
  const refine = (a: SweepPoint, b: SweepPoint): void => {
    const steps = (b.x - a.x) / LATTICE;
    if (steps > 1) {
      // Probe off-centre first (0.45), then 0.2 and 0.8 so two thresholds inside a stretch cannot cancel out at one point.
      // Then beside each end: an amount taken at once there can be made up by the threshold after it a few steps
      // on, so that the stretch is a straight line but for those steps.
      const probes = [0.45, ...(steps >= 4 ? [0.2, 0.8] : [])].map((f) => Math.min(steps - 1, Math.max(1, Math.round(steps * f))));
      let split: SweepPoint | undefined;
      for (const idx of new Set([...probes, 1, steps - 1])) {
        const m = evaluate(a.x + LATTICE * idx);
        if (!straight(a, m, b)) {
          split = m;
          break;
        }
      }
      if (split) {
        refine(a, split);
        refine(split, b);
        return;
      }
    }
    out.push(b);
  };
  for (let x = 0; x < last; ) {
    const next = Math.min(last, x < CELLS_TO ? x + CELL : x * 2);
    refine(out.at(-1)!, evaluate(next));
    x = next;
  }
  return out;
}

/** What is taken at once inside a step of the lattice, from its whole pounds: for a step with no line to one side of it. */
function onceWithin(cell: Run, exact: (x: number) => number): { at: number; amount: number; slope: number } | null {
  let [at, jump] = [cell.to, 0];
  for (let x = cell.from + 1; x <= cell.to; x++) {
    const change = exact(x) - exact(x - 1);
    if (Math.abs(change) > Math.abs(jump)) [at, jump] = [x, change];
  }
  if (Math.abs(jump) < AT_ONCE) return null;
  // The other pounds of the step have its rate.
  const slope = (cell.end - cell.start - jump) / (cell.to - cell.from - 1);
  return { at, amount: jump - slope, slope };
}

/**
 * One deduction as straight runs that meet at whole pounds. A threshold inside a step of the lattice is where
 * the lines either side of it cross; lines that do not cross there are an amount taken at once.
 */
function runsOf(points: readonly SweepPoint[], key: keyof Smooth, exact: (x: number) => number): { runs: Run[]; steps: { at: number; amount: number }[] } {
  const straight: Run[] = [];
  for (const [n, b] of points.slice(1).entries()) {
    const a = points[n]!;
    const cell = { from: a.x, to: b.x, start: a.v[key], end: b.v[key] };
    const last = straight.at(-1);
    if (last && Math.abs(slopeOf(last) - slopeOf(cell)) <= PENNIES / (last.to - last.from) + PENNIES / (cell.to - cell.from)) Object.assign(last, { to: cell.to, end: cell.end });
    else straight.push(cell);
  }
  // Two steps can be in line by chance, one with an amount taken at once in it and one with a threshold.
  const wide = (r: Run) => r.to - r.from > 2 * LATTICE;
  const runs: Run[] = [];
  const steps: { at: number; amount: number }[] = [];
  for (let n = 0; n < straight.length; n++) {
    const cell = straight[n]!;
    const [left, right] = [runs.at(-1), straight[n + 1]];
    if (wide(cell) || !left || !right || !wide(left) || !wide(right)) {
      const once = wide(cell) ? null : onceWithin(cell, exact);
      if (!once) {
        runs.push({ ...cell });
        continue;
      }
      const { at, amount, slope } = once;
      steps.push({ at, amount });
      runs.push({ ...cell, to: at, end: cell.start + slope * (at - cell.from) }, { ...cell, from: at, start: cell.end - slope * (cell.to - at) });
      continue;
    }
    const [before, after] = [(x: number) => left.end + slopeOf(left) * (x - cell.from), (x: number) => right.start - slopeOf(right) * (cell.to - x)];
    const turn = slopeOf(right) - slopeOf(left);
    const crossing = Math.abs(turn) < 1e-6 ? NaN : cell.from + (before(cell.from) - after(cell.from)) / turn;
    let at = Math.round(crossing);
    const once = at >= cell.from && at <= cell.to ? onceWithin(cell, exact) : null;
    if (once) {
      // Lines that cross may still have an amount between them, when the rate changes beside it.
      at = once.at;
      steps.push({ at, amount: after(at) - before(at) });
    } else if (!(at >= cell.from && at <= cell.to)) {
      at = cell.from + 1;
      while (at < cell.to && Math.abs(exact(at) - after(at)) > Math.abs(exact(at) - before(at))) at++;
      steps.push({ at, amount: after(at) - before(at) });
    }
    // Both lines run on to the threshold: at it, one deduction may have two values, before and after the step.
    Object.assign(left, { end: before(at), to: at });
    Object.assign(right, { start: after(at), from: at });
  }
  return { runs: runs.filter((r) => r.to > r.from), steps };
}

/**
 * The marginal rate along an axis, as the stretches where it is constant: the change in each deduction over
 * the change in pay (or in your own pension contribution), with the thresholds found where the rates either
 * side meet, and what is taken all at once at a threshold kept apart from the rates.
 */
export function rateSweep(i: TaxInputs, axis: SweepAxis, upTo: number): RateSweep {
  const seen = new Map<number, SweepPoint>();
  const evaluate = (x: number): SweepPoint => {
    let p = seen.get(x);
    if (!p) seen.set(x, (p = { x, v: smoothed(axis === 'pay' ? { ...i, pay: x } : { ...i, pension: x }) }));
    return p;
  };
  const end = Math.max(1_000, Math.round(upTo));
  const points = sweepPoints(evaluate, end);
  const sign = axis === 'pay' ? 1 : -1;
  const lines = RATE_PARTS.filter((part) => axis === 'pension' || part !== 'relief').map((part) => ({ part, ...runsOf(points, part, (x) => evaluate(x).v[part]) }));
  const steps = lines
    .flatMap(({ part, steps: list }) => list.map((s) => ({ at: s.at, amount: Math.round(sign * s.amount), part })))
    .filter((s) => s.at <= end && s.amount !== 0)
    .sort((a, b) => a.at - b.at);
  const allowance = runsOf(points, 'allowance', (x) => evaluate(x).v.allowance).runs;
  const slopeAt = (runs: readonly Run[], x: number) => {
    const r = runs.find((q) => x < q.to) ?? runs.at(-1);
    return r ? slopeOf(r) : 0;
  };
  const cuts = [...new Set([0, ...lines.flatMap((l) => l.runs.map((r) => r.from)), ...steps.map((s) => s.at)])].filter((x) => x < end).sort((a, b) => a - b);
  const zones: RateZone[] = [];
  for (const [n, from] of cuts.entries()) {
    const to = cuts[n + 1] ?? end;
    const middle = (from + to) / 2;
    const parts: RateParts = { incomeTax: 0, ni: 0, studentLoan: 0, hicbc: 0, pensionCharge: 0, relief: 0 };
    for (const l of lines) parts[l.part] = sign * slopeAt(l.runs, middle) || 0;
    const zone = { from, to, rate: RATE_PARTS.reduce((s, k) => s + parts[k], 0), parts, taper: Math.abs(slopeAt(allowance, middle)) > 0.1 };
    const last = zones.at(-1);
    const same = last && last.taper === zone.taper && !steps.some((s) => s.at === from) && RATE_PARTS.every((k) => Math.abs(last.parts[k] - parts[k]) < SAME_RATE);
    if (!same) {
      zones.push(zone);
      continue;
    }
    // Each by its width: a few pounds with a threshold in them do not set the rate of all that follows.
    const share = (to - from) / (to - last.from);
    for (const k of RATE_PARTS) last.parts[k] += (parts[k] - last.parts[k]) * share;
    last.rate = RATE_PARTS.reduce((s, k) => s + last.parts[k], 0);
    last.to = to;
  }
  return { zones, steps };
}

/** The sweep's zones alone. */
export const rateZones = (i: TaxInputs, axis: SweepAxis, upTo: number): RateZone[] => rateSweep(i, axis, upTo).zones;

/** The zone a point on the axis is in (the one starting there, at a threshold). */
export const zoneAt = (zones: readonly RateZone[], x: number): RateZone | undefined => zones.find((z) => x >= z.from && x < z.to) ?? zones.at(-1);

/** What it takes to bring adjusted net income down to a threshold by paying more into a pension, and what that costs you. */
export interface TaperEscape {
  threshold: number;
  /** More into the pension (gross), and how much less you take home for it. */
  contribution: number;
  cost: number;
}

/** Null when income is under the threshold already, or pay cannot cover it. */
export function escapeThreshold(i: TaxInputs, threshold: number, now: TaxOutcome = taxOutcome(i)): TaperEscape | null {
  const over = now.calc.adjustedNetIncome - threshold;
  if (over <= 0) return null;
  // Whole pounds up, so the income ends at the threshold or under it.
  const contribution = Math.ceil(over - 1e-9);
  const then = taxOutcome({ ...i, pension: i.pension + contribution });
  if (then.pensionLimited || then.calc.adjustedNetIncome > threshold + 0.005) return null;
  return { threshold, contribution, cost: fromMinor(toMinor(now.takeHome) - toMinor(then.takeHome)) };
}

// ─── Side by side ────────────────────────────────────────────────────────────────────────────────

/** One line of a comparison: money you keep counts up, money taken counts down. */
export interface OutcomeLine {
  id: string;
  label: string;
  value: (o: TaxOutcome) => number;
  /** Whether more of it is worse for you. */
  cost: boolean;
  /** Always shown, even at nil on both sides. */
  always?: boolean;
  total?: boolean;
}

export const OUTCOME_LINES: OutcomeLine[] = [
  { id: 'tax-pay', label: 'Income tax on pay and profits', value: (o) => o.tax.pay, cost: true, always: true },
  { id: 'tax-property', label: 'Income tax on property', value: (o) => o.tax.property, cost: true },
  { id: 'tax-savings', label: 'Income tax on interest', value: (o) => o.tax.savings, cost: true },
  { id: 'tax-dividends', label: 'Income tax on dividends', value: (o) => o.tax.dividends, cost: true },
  { id: 'adjustments', label: 'Foreign tax credit and Gift Aid', value: (o) => o.adjustments, cost: true },
  { id: 'ni', label: 'Employee National Insurance', value: (o) => o.employeeNi, cost: true, always: true },
  { id: 'class4', label: 'Class 4 National Insurance', value: (o) => o.class4, cost: true },
  { id: 'student-loan', label: 'Student loan', value: (o) => o.studentLoan, cost: true },
  { id: 'hicbc', label: 'High Income Child Benefit Charge', value: (o) => o.hicbc, cost: true },
  { id: 'pension-charge', label: 'Pension annual allowance charge', value: (o) => o.pension.charge, cost: true },
  { id: 'deductions', label: 'Taken altogether', value: (o) => o.deductions, cost: true, always: true, total: true },
  { id: 'take-home', label: 'Take-home', value: (o) => o.takeHome, cost: false, always: true, total: true },
  { id: 'pension', label: 'Into your pension', value: (o) => o.pension.paidIn, cost: false, always: true },
  { id: 'retained', label: 'Kept altogether', value: (o) => o.retained, cost: false, always: true, total: true },
];

export interface ComparedLine {
  id: string;
  label: string;
  a: number;
  b: number;
  change: number;
  cost: boolean;
  total: boolean;
}

/** Two outcomes line by line, leaving out what neither has (`every`: leaving out nothing, so that which lines there are says nothing). */
export function compareOutcomes(a: TaxOutcome, b: TaxOutcome, every = false): ComparedLine[] {
  return OUTCOME_LINES.map((l) => ({ id: l.id, label: l.label, a: l.value(a), b: l.value(b), change: fromMinor(toMinor(l.value(b)) - toMinor(l.value(a))), cost: l.cost, total: Boolean(l.total), always: l.always }))
    .filter((l) => every || l.always || l.a !== 0 || l.b !== 0)
    .map(({ always: _always, ...l }) => l);
}

/** The same income in two tax years, each with the allowance the years before it left (`inTaxYear`). */
export function compareTaxYears(i: TaxInputs, from: PlanningTaxYear, to: PlanningTaxYear, start: TaxInputs = i): { from: TaxOutcome; to: TaxOutcome; lines: ComparedLine[] } {
  const a = taxOutcome(inTaxYear(i, from, start));
  const b = taxOutcome(inTaxYear(i, to, start));
  return { from: a, to: b, lines: compareOutcomes(a, b) };
}

/**
 * What a year's figures rest on that is not set for it yet: a table row it takes from the year before.
 * Only what the scenario uses.
 */
export function yearCaveats(i: TaxInputs): string[] {
  const ty = taxYear(i.taxYear);
  const row = TAX_YEAR_PARAMS.find((r) => r.from === i.taxYear);
  const before = taxYear(i.taxYear - 1).label;
  const out: string[] = [];
  if (i.scottish && row?.scottishBands === undefined) out.push(`Scottish income tax bands for ${ty.label} are not set in law yet, so ${before}’s are used, for property income too.`);
  if ((i.studentLoan !== 'none' || i.postgraduateLoan) && row?.studentLoan === undefined) out.push(`Student loan thresholds for ${ty.label} are not known here yet, so ${before}’s are used.`);
  if (i.children > 0 && !CHILD_BENEFIT_RATES.some((r) => r.from === i.taxYear)) out.push(`Child Benefit rates for ${ty.label} are not known here yet, so ${before}’s are used.`);
  if (i.studentLoan === 'plan5' && taxYearParams(ty).studentLoan?.plan5 === null) out.push(`No Plan 5 repayments are due for ${ty.label}: they start in April 2026.`);
  return out;
}
