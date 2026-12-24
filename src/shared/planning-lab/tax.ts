// Planning Lab, tax (docs/FORMULAS.md §23, "Tax and taper"): a year's tax on figures you choose, over
// the same liability a Self Assessment return is worked out with (taxcalc.ts), with what payroll takes
// (National Insurance), what goes into a pension and the annual allowance it uses.
//
// Pure: every band, rate and limit is the tax year's (uk.ts). What is worked out here that no table
// holds is the marginal rate, by measuring it: the change in what you keep over the change in pay.

import { fromMinor, toMinor } from '../money';
import { employeeNi } from '../paye';
import { computeTax, type StudentLoanPlan, type TaxCalcResult } from '../taxcalc';
import { childBenefitWeeks, grossUpReliefAtSource, pensionAnnualAllowance, pensionCarryForward, PENSION_CARRY_FORWARD_YEARS, TAX_YEAR_PARAMS, taxYear, taxYearParams, type TaxYear, type TaxYearParams } from '../uk';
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
  /** Foreign tax taken from them that UK tax gives credit for (at most the treaty rate). */
  foreignTax: number;
  /** Rent less its costs. */
  property: number;
  /** Trading profit. */
  selfEmployment: number;
  /** Pensions received and other taxable income (no National Insurance on it). */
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
  property: 0,
  selfEmployment: 0,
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

/**
 * Child Benefit a week, eldest or only child and each other, by tax year (docs/UK_RULES.md, "Child
 * Benefit"). 2027/28's rates are not in force, so the latest row stands for it and the page says so.
 */
export const CHILD_BENEFIT_RATES: readonly { from: number; eldest: number; other: number }[] = [
  { from: 2025, eldest: 26.05, other: 17.25 },
  { from: 2026, eldest: 27.05, other: 17.9 },
];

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

/** One year's tax and what is left of it, for a set of inputs. */
export function taxOutcome(i: TaxInputs): TaxOutcome {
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
  const [interest, ukDiv, foreignDiv, property, profit, other] = [pence(i.interest), pence(i.ukDividends), pence(i.foreignDividends), pence(i.property), pence(i.selfEmployment), pence(i.other)];
  const foreignTax = Math.min(pence(i.foreignTax), foreignDiv);
  const gift = pence(i.giftAid);
  const childBenefit = childBenefitFor(ty, i.children);
  const plans: StudentLoanPlan[] = [...(i.studentLoan === 'none' ? [] : [i.studentLoan]), ...(i.postgraduateLoan ? (['postgraduate'] as const) : [])];

  const calc = computeTax({
    ty,
    scottish,
    nonSavings: { employment: fromMinor(taxablePay), selfEmployment: fromMinor(profit), property: fromMinor(property), other: fromMinor(other) },
    savings: fromMinor(interest),
    dividends: fromMinor(ukDiv + foreignDiv),
    ...(foreignTax > 0 ? { foreignDividends: [{ label: 'Foreign dividends', amount: fromMinor(foreignDiv), taxTaken: fromMinor(foreignTax) }] } : {}),
    bandExtension: { reliefAtSource: fromMinor(atSource), giftAid: gift > 0 ? grossUpReliefAtSource(fromMinor(gift), ty) : 0 },
    ...(childBenefit > 0 ? { childBenefit } : {}),
    // Repayments are on pay after a sacrifice but before net-pay contributions, as payroll works them out.
    ...(plans.length ? { studentLoan: { plans, deductedByEmployers: 0, earned: fromMinor(cashPay + profit), unearned: fromMinor(interest + ukDiv + foreignDiv + property + other) } } : {}),
  });

  // National Insurance on twelve equal months.
  const ni = toMinor(employeeNi(fromMinor(Math.round(cashPay / 12)), ty.start) ?? 0) * 12;

  const employer = pence(i.employerPension);
  const paidIn = own + employer;
  const total = toMinor(calc.totalIncome);
  const threshold = clamp0(total - atSource + sacrificed);
  const adjusted = total + netPay + sacrificed + employer;
  const tapered = toMinor(pensionAnnualAllowance(ty, { threshold: fromMinor(threshold), adjusted: fromMinor(adjusted) }));
  const allowance = i.flexiblyAccessed ? Math.min(tapered, toMinor(p.moneyPurchaseAnnualAllowance)) : tapered;
  const earlier = i.flexiblyAccessed ? [] : i.carryForward.slice(-PENSION_CARRY_FORWARD_YEARS).map((c, n, all) => ({ startYear: ty.startYear - all.length + n, allowance: pence(c), used: 0 }));
  const ledger = pensionCarryForward([...earlier, { startYear: ty.startYear, allowance, used: paidIn }]);
  const mine = ledger.at(-1)!;
  const carriedIn = earlier.reduce((s, y) => s + y.allowance, 0);
  const carriedUsed = mine.drew.reduce((s, d) => s + d.amount, 0);
  const charge = allowanceCharge(mine.uncovered, calc, p, scottish);

  const relief = at(atSource - toMinor(calc.reliefAtSourceOverCap), p.reliefAtSourceRate);
  const byKind = taxByKind(calc, property, taxablePay + profit + other);
  const incomeTax = toMinor(calc.incomeTaxDue);
  const adjustments = incomeTax - toMinor(byKind.pay) - toMinor(byKind.property) - toMinor(byKind.savings) - toMinor(byKind.dividends);
  const loan = toMinor(calc.studentLoan?.due ?? 0);
  const deductions = incomeTax + ni + toMinor(calc.class4) + loan + toMinor(calc.hicbc) + charge;
  const received = taxablePay + interest + ukDiv + foreignDiv - foreignTax + property + profit + other + toMinor(childBenefit);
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
    class4: calc.class4,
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
}

export interface RateZone {
  from: number;
  to: number;
  /** Of each pound more in the zone: what is lost (pay), or what relief saves (a pension contribution). */
  rate: number;
  parts: RateParts;
  /** The personal allowance is being withdrawn in this zone. */
  taper: boolean;
}

export type SweepAxis = 'pay' | 'pension';

/** What each £1 a year more of an axis changes, without the whole-pound roundings that would jitter a rate. */
interface Smooth {
  incomeTax: number;
  ni: number;
  studentLoan: number;
  hicbc: number;
  pensionCharge: number;
  allowance: number;
}

function smoothed(o: TaxOutcome): Smooth {
  const p = taxYearParams(o.year);
  const span = p.hicbc.fullAt - p.hicbc.threshold;
  const share = Math.min(1, Math.max(0, (o.calc.adjustedNetIncome - p.hicbc.threshold) / span));
  return {
    incomeTax: o.incomeTax,
    ni: o.employeeNi + o.class4,
    studentLoan: (o.calc.studentLoan?.lines ?? []).reduce((s, l) => s + l.amount * (l.rate ?? 0), 0),
    hicbc: o.childBenefit * share,
    pensionCharge: o.pension.charge,
    allowance: o.personalAllowance,
  };
}

/** Pay at which each of the year's thresholds is met, with the scenario's other income in place. */
function payBreaks(i: TaxInputs, upTo: number): number[] {
  const p = taxYearParams(i.taxYear);
  const base = taxOutcome({ ...i, pay: Math.max(i.pension, 0) });
  // Pay already given to a pension before tax, and what other income adds to the total and takes off it.
  const beforeTax = i.pensionMethod === 'relief-at-source' ? 0 : Math.max(0, i.pension);
  const sacrificed = i.pensionMethod === 'salary-sacrifice' ? Math.max(0, i.pension) : 0;
  const otherTotal = base.calc.totalIncome - base.taxablePay;
  const nonSavings = i.selfEmployment + i.property + i.other;
  const ext = base.calc.bandExtension;
  const ani = (x: number) => x - otherTotal + ext + beforeTax;
  const out: number[] = [sacrificed, beforeTax];
  if (p.employeeNi) out.push(p.employeeNi.primaryThresholdMonthly * 12 + sacrificed, p.employeeNi.upperEarningsLimitMonthly * 12 + sacrificed);
  out.push(p.personalAllowance - nonSavings + beforeTax);
  out.push(ani(p.personalAllowanceTaperThreshold), ani(p.personalAllowanceTaperThreshold + 2 * p.personalAllowance));
  if (i.children > 0) out.push(ani(p.hicbc.threshold), ani(p.hicbc.fullAt));
  const limits = i.scottish && p.scottishBands ? p.scottishBands.flatMap((b, n) => (b.upTo === null ? [] : [b.upTo + (n === 0 ? 0 : ext)])) : [p.basicRateLimit + ext, p.additionalRateThreshold + ext];
  for (const l of limits) out.push(p.personalAllowance + l - nonSavings + beforeTax, l - nonSavings + beforeTax);
  if (p.studentLoan) {
    if (i.studentLoan !== 'none') out.push((p.studentLoan[i.studentLoan] ?? 0) - i.selfEmployment + sacrificed);
    if (i.postgraduateLoan) out.push(p.studentLoan.postgraduate - i.selfEmployment + sacrificed);
  }
  return out.filter((x) => x > 0 && x < upTo).map(Math.round);
}

const AXIS_STEP = 1_000;
/** Two rates this close are one zone: the pennies and pounds a step rounds by, not a threshold. */
const SAME_RATE = 0.0015;

/**
 * The marginal rate along an axis, as the stretches where it is constant: the change in each deduction
 * over the change in pay (or in your own pension contribution), between a grid of £1,000 steps and every
 * threshold of the year. Where a step has one threshold in it that the list does not know (interest or
 * dividends pushed over a limit), the point it is met is worked out from the rates either side.
 */
export function rateZones(i: TaxInputs, axis: SweepAxis, upTo: number): RateZone[] {
  const evaluate = (x: number) => smoothed(taxOutcome(axis === 'pay' ? { ...i, pay: x } : { ...i, pension: x }));
  const end = Math.max(AXIS_STEP, Math.round(upTo));
  const points = [...new Set([...Array.from({ length: Math.floor(end / AXIS_STEP) + 1 }, (_, n) => n * AXIS_STEP), end, ...(axis === 'pay' ? payBreaks(i, end) : [])])].sort((a, b) => a - b);
  const values = points.map(evaluate);
  const sign = axis === 'pay' ? 1 : -1;
  const between = (a: number, b: number, va: Smooth, vb: Smooth): RateZone => {
    const d = (k: keyof Smooth) => (sign * (vb[k] - va[k])) / (b - a);
    const parts = { incomeTax: d('incomeTax'), ni: d('ni'), studentLoan: d('studentLoan'), hicbc: d('hicbc'), pensionCharge: d('pensionCharge') };
    return { from: a, to: b, rate: parts.incomeTax + parts.ni + parts.studentLoan + parts.hicbc + parts.pensionCharge, parts, taper: Math.abs(vb.allowance - va.allowance) >= 1 };
  };
  let steps = points.slice(1).map((b, n) => between(points[n]!, b, values[n]!, values[n + 1]!));
  // A step whose rate lies between its neighbours' has one kink in it.
  steps = steps.flatMap((s, n) => {
    const [before, after] = [steps[n - 1], steps[n + 1]];
    if (!before || !after || s.to - s.from < 2) return [s];
    const [lo, hi] = [Math.min(before.rate, after.rate), Math.max(before.rate, after.rate)];
    if (hi - lo < SAME_RATE || s.rate <= lo + SAME_RATE || s.rate >= hi - SAME_RATE) return [s];
    const kink = Math.round(s.from + ((s.to - s.from) * (after.rate - s.rate)) / (after.rate - before.rate));
    if (kink <= s.from || kink >= s.to) return [s];
    const mid = evaluate(kink);
    return [between(s.from, kink, evaluate(s.from), mid), between(kink, s.to, mid, evaluate(s.to))];
  });
  const zones: RateZone[] = [];
  for (const s of steps) {
    const last = zones.at(-1);
    const same = last && Math.abs(last.rate - s.rate) < SAME_RATE && last.taper === s.taper && (Object.keys(s.parts) as (keyof RateParts)[]).every((k) => Math.abs(last.parts[k] - s.parts[k]) < SAME_RATE);
    if (!same) {
      zones.push({ ...s });
      continue;
    }
    const w = (last.to - last.from) / (s.to - last.from);
    const mix = (a: number, b: number) => a * w + b * (1 - w);
    last.parts = Object.fromEntries((Object.keys(s.parts) as (keyof RateParts)[]).map((k) => [k, mix(last.parts[k], s.parts[k])])) as unknown as RateParts;
    last.rate = mix(last.rate, s.rate);
    last.to = s.to;
  }
  return zones;
}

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

/** Two outcomes line by line, leaving out what neither has. */
export function compareOutcomes(a: TaxOutcome, b: TaxOutcome): ComparedLine[] {
  return OUTCOME_LINES.map((l) => ({ id: l.id, label: l.label, a: l.value(a), b: l.value(b), change: fromMinor(toMinor(l.value(b)) - toMinor(l.value(a))), cost: l.cost, total: Boolean(l.total), always: l.always }))
    .filter((l) => l.always || l.a !== 0 || l.b !== 0)
    .map(({ always: _always, ...l }) => l);
}

/** The same income in two tax years. */
export function compareTaxYears(i: TaxInputs, from: PlanningTaxYear, to: PlanningTaxYear): { from: TaxOutcome; to: TaxOutcome; lines: ComparedLine[] } {
  const a = taxOutcome({ ...i, taxYear: from });
  const b = taxOutcome({ ...i, taxYear: to });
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
