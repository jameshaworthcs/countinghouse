// Planning Lab, drawdown (docs/FORMULAS.md §23, "Drawdown"): a year-by-year path of what you hold, by
// wrapper, from today through retirement: what is paid in until you stop work, then what each year's
// spending is drawn from, the income tax and capital gains tax on it (taxcalc.ts) and what is left.
//
// The projection model (server/analytics/model.ts) has closed-form moments, which withdrawals and tax
// that depend on the path do not. So a central path compounds at the median, and the range comes from
// a seeded simulation: the same inputs always give the same figures. With nothing drawn, both are the
// projection model's own (tests/planning.test.ts checks it).
//
// Money here is in pounds as floating point, as in the projection model: estimates, rounded for display.

import { addYears, diffDays, type ISODate } from '../dates';
import { logParams } from '../growth';
import { fromMinor, toMinor } from '../money';
import { paidToday, type RisingPension } from '../pension-increases';
import { computeTax } from '../taxcalc';
import { ageOn, lisaRules, pensionAccessDate, statePensionDate, taxYear, taxYearOf, taxYearParams, type TaxYear, type TaxYearParams } from '../uk';

/** What is drawn on first once a pension can be. Before then it is always savings, the GIA and ISAs. */
export const DRAW_ORDERS = ['basic-band', 'allowance', 'isa-first', 'pension-first'] as const;
export type DrawOrder = (typeof DRAW_ORDERS)[number];
export const DRAW_ORDER_LABELS: Record<DrawOrder, { label: string; detail: string }> = {
  'basic-band': { label: 'Pension to the top of the basic rate, then ISAs', detail: 'Taxable pension up to where the higher rate starts, then savings, the GIA and ISAs.' },
  allowance: { label: 'Pension to the personal allowance, then ISAs', detail: 'Taxable pension only up to the personal allowance, then savings, the GIA and ISAs, then the rest of the pension.' },
  'isa-first': { label: 'Savings and ISAs first, pension last', detail: 'Savings, the GIA and ISAs until they run out, then the pension.' },
  'pension-first': { label: 'Pension first, ISAs last', detail: 'The pension until it runs out, whatever rate it is taxed at, then savings, the GIA and ISAs.' },
};

/** How the tax-free part of a pension is taken. */
export const TAX_FREE_STYLES = ['each-withdrawal', 'phased'] as const;
export type TaxFreeStyle = (typeof TAX_FREE_STYLES)[number];

/** A final-salary pension with an age or a rule of its own: what it pays a year, in today's money, from when, and how it rises before and after. */
export interface SchemePension extends RisingPension {
  name: string;
  age: number;
}

export interface DrawdownInputs {
  age: number;
  retireAge: number;
  /** The age the plan runs to: a choice, not a forecast of how long you live. */
  toAge: number;
  /** A year, in today's money, after tax. */
  spending: number;
  cash: number;
  isa: number;
  lisa: number;
  gia: number;
  /** What the GIA's holdings cost: the rest of its value is gain. */
  giaCost: number;
  pension: number;
  /** Paid in a month until you retire. The pension's with the employer's and tax relief, the LISA's without its bonus. */
  payCash: number;
  payIsa: number;
  payLisa: number;
  payGia: number;
  payPension: number;
  /** Dividends the GIA pays a year, as a share of its value (part of the return, and taxed). */
  giaYield: number;
  /** A year, in today's money. */
  statePension: number;
  /** Final-salary pensions paid from their own schemes' ages. */
  schemePensions: SchemePension[];
  /** Any other pension, together, from one age, rising with inflation. */
  otherPension: number;
  otherPensionAge: number;
  /** Tax-free lump sums already taken from pensions, in pounds. */
  lumpSumTaken: number;
  order: DrawOrder;
  taxFree: TaxFreeStyle;
  /** Tax bands and allowances rise with inflation, or stay as they are in pounds. */
  bands: 'inflation' | 'frozen';
  scottish: boolean;
  /** Investments and pensions as one portfolio: mean return a year before charges, volatility, charges, and the uncertainty (standard deviation) of the mean itself. */
  expectedReturn: number;
  returnUncertainty: number;
  volatility: number;
  fee: number;
  cashRate: number;
  inflation: number;
  contributionGrowth: number;
  statePensionGrowth: number;
}

export interface DrawdownContext {
  on: ISODate;
  /** When known, and still the age given: pension and State Pension ages go by it. */
  dateOfBirth?: ISODate | undefined;
  /** When your State Pension starts, by HMRC's forecast when it says: used with your date of birth. Else the timetable's. */
  statePensionFrom?: ISODate | undefined;
}

export interface DrawdownAges {
  /** The date of birth used: yours, or a birthday today at the age given. */
  dateOfBirth: ISODate;
  /** The birthday a pension opens on for this plan. One open at 55 can shut again on 6 April 2028, until 57 (`pensionOpen`). */
  pensionFrom: ISODate;
  /** 55 or 57: the normal minimum pension age that applies. */
  pensionAge: number;
  statePensionFrom: ISODate;
  statePensionAge: number;
  lisaFrom: ISODate;
  lisaPaymentsEnd: ISODate;
}

/** Whether a private pension not yet touched can be drawn on a day. One already in drawdown stays open when the age rises. */
export const pensionOpen = (dateOfBirth: ISODate, date: ISODate): boolean => date >= pensionAccessDate(dateOfBirth, date);

/** `retireAge`: when the plan starts to draw (unset: now). A pension opens at 55 for it only if one of its years can begin before the age is 57. */
export function drawdownAges(age: number, ctx: DrawdownContext, retireAge: number = age): DrawdownAges {
  const yours = ctx.dateOfBirth !== undefined && ageOn(ctx.dateOfBirth, ctx.on) === age;
  const dateOfBirth = yours ? ctx.dateOfBirth! : addYears(ctx.on, -age);
  let draws = addYears(ctx.on, Math.max(0, retireAge - age));
  for (let n = 1; draws < pensionAccessDate(dateOfBirth); n++) draws = addYears(ctx.on, Math.max(0, retireAge - age) + n);
  const pensionFrom = pensionAccessDate(dateOfBirth, draws);
  // A forecast is about you: at another age, the plan is someone else's.
  const statePensionFrom = (yours ? ctx.statePensionFrom : undefined) ?? statePensionDate(dateOfBirth);
  const lisa = lisaRules(dateOfBirth, ctx.on);
  return { dateOfBirth, pensionFrom, pensionAge: ageOn(dateOfBirth, pensionFrom), statePensionFrom, statePensionAge: ageOn(dateOfBirth, statePensionFrom), lisaFrom: lisa.penaltyFreeFrom!, lisaPaymentsEnd: lisa.contributionsEnd! };
}

export interface Balances {
  cash: number;
  isa: number;
  lisa: number;
  gia: number;
  pension: number;
}
const WRAPPERS = ['cash', 'isa', 'lisa', 'gia', 'pension'] as const;
export const totalOf = (b: Balances) => WRAPPERS.reduce((s, k) => s + b[k], 0);

/** Where a year's spending came from, in future pounds. */
export interface YearSources {
  statePension: number;
  otherPension: number;
  cash: number;
  gia: number;
  isa: number;
  pensionTaxFree: number;
  pensionTaxed: number;
}

export interface DrawdownYear {
  /** Your age as the year starts. */
  age: number;
  date: ISODate;
  /** Divide by it for today's money. */
  deflator: number;
  phase: 'working' | 'bridge' | 'pension' | 'state-pension';
  /** Future pounds, as everything below. */
  target: number;
  sources: YearSources;
  /** Income tax and capital gains tax on it. */
  tax: number;
  /** Spending the plan could not meet. */
  shortfall: number;
  /** The shortfall is while untouched pension you hold cannot be reached yet. */
  locked: boolean;
  close: Balances;
  /** What of the pension left is already in drawdown: open still in a year the rest is shut. */
  inDrawdown: number;
  /** Tax-free lump sum allowance left, in pounds of the day: it does not rise with inflation. */
  lumpSumLeft: number;
}

export interface DrawdownPath {
  open: Balances;
  years: DrawdownYear[];
  /** The age spending first could not be met in full; null when it always was. */
  shortAge: number | null;
  /** Tax over the plan, in today's money. */
  taxToday: number;
  /** What is left at the end, in today's money. */
  leftToday: number;
}

/** The highest taxable income below the higher rate, for income from pensions. */
function basicTop(p: TaxYearParams, scottish: boolean): number {
  if (scottish && p.scottishBands) {
    const n = p.scottishBands.findIndex((b) => b.name === 'higher');
    const below = p.scottishBands[n - 1]?.upTo;
    if (below) return below;
  }
  return p.basicRateLimit;
}

/** One place money is drawn from: what `x` of it brings, up to a cap. */
interface Step {
  cap: number;
  /** What x brings in, and what of it is taxed as income and as a gain. */
  draw(x: number): { cash: number; taxed: number; gain: number };
  take(x: number): void;
  /** Whether what it brings can change the tax. */
  taxable: boolean;
}

/** The growth of each year: the invested portfolio's factor after charges. */
type GrowthOf = (year: number) => number;

/** A year of the plan, before any money: worked out once for every path. */
interface PlanYear {
  age: number;
  date: ISODate;
  ty: TaxYear;
  p: TaxYearParams;
  deflator: number;
  /** A State Pension that starts part-way through the year is paid for that part of it. */
  statePensionShare: number;
}

function planYears(i: DrawdownInputs, ctx: DrawdownContext, ages: DrawdownAges): PlanYear[] {
  const startYear = taxYearOf(ctx.on).startYear;
  return Array.from({ length: Math.max(0, Math.round(i.toAge - i.age)) }, (_, t) => {
    const [date, end] = [addYears(ctx.on, t), addYears(ctx.on, t + 1)];
    const ty = taxYear(startYear + t);
    return { age: i.age + t, date, ty, p: taxYearParams(ty), deflator: Math.pow(1 + i.inflation, t), statePensionShare: Math.min(1, Math.max(0, diffDays(ages.statePensionFrom, end) / diffDays(date, end))) };
  });
}

/**
 * How much to draw, up to `cap`, for `over` (what is left of the year's money once its spending is met)
 * to come to nothing: false position between nothing and the cap, halving the weight of the side that
 * stays. All of the cap when even that does not cover the year.
 */
function amountFor(over: (x: number) => number, cap: number, atNothing: number, tolerance: number): number {
  let [lo, below] = [0, atNothing];
  let [hi, above] = [cap, over(cap)];
  if (above <= 0) return cap;
  for (let n = 0; n < 60 && hi - lo > 0.001; n++) {
    const x = hi - (above * (hi - lo)) / (above - below);
    const v = over(x);
    if (Math.abs(v) <= tolerance / 2) return x;
    if (v > 0) {
      [hi, above] = [x, v];
      below /= 2;
    } else {
      [lo, below] = [x, v];
      above /= 2;
    }
  }
  return hi;
}

/**
 * One path. `growthOf` gives the portfolio's growth each year; `tolerance` is how close, in pounds, a
 * year's withdrawal is worked out to what it must fund; `known`, by year, the tax already worked out on
 * pensions alone, which many simulated paths have in common.
 */
function walk(i: DrawdownInputs, ages: DrawdownAges, calendar: readonly PlanYear[], growthOf: GrowthOf, tolerance: number, known: Map<number, number>[] = []): DrawdownPath {
  const years: DrawdownYear[] = [];
  const s = { cash: Math.max(0, i.cash), isa: Math.max(0, i.isa), lisa: Math.max(0, i.lisa), gia: Math.max(0, i.gia), pot: Math.max(0, i.pension), drawdown: 0 };
  let giaCost = Math.min(Math.max(0, i.giaCost), s.gia);
  let lumpSum = 0;
  const open: Balances = { cash: s.cash, isa: s.isa, lisa: s.lisa, gia: s.gia, pension: s.pot };
  let shortAge: number | null = null;
  let taxToday = 0;

  for (const [t, { age, date, ty, p, deflator, statePensionShare }] of calendar.entries()) {
    // Limits of the tax tables in this year's pounds: risen with inflation, or as they are.
    const k = i.bands === 'inflation' ? deflator : 1;
    const allowanceLeft = () => Math.max(0, (p.lumpSumAllowance ?? 0) - i.lumpSumTaken - lumpSum);
    const retired = age >= i.retireAge;
    const reachable = pensionOpen(ages.dateOfBirth, date);
    const sources: YearSources = { statePension: 0, otherPension: 0, cash: 0, gia: 0, isa: 0, pensionTaxFree: 0, pensionTaxed: 0 };
    let tax = 0;
    let shortfall = 0;
    const target = retired ? i.spending * deflator : 0;

    if (retired) {
      sources.statePension = i.statePension * Math.pow(1 + i.statePensionGrowth, t) * statePensionShare;
      // Each rises by one rule until its scheme's age and by another from it. Past that age today, it is paid already.
      const until = (x: SchemePension) => Math.max(0, x.age - i.age);
      const due = i.schemePensions.reduce((sum, x) => sum + (age >= x.age ? paidToday(x, until(x), t - until(x), i.inflation) : 0), age >= i.otherPensionAge ? i.otherPension : 0);
      sources.otherPension = due * deflator;
      const fixed = sources.statePension + sources.otherPension;
      // Interest and dividends outside ISAs, on what the year starts with, are taxed whether spent or not.
      const interest = s.cash * Math.max(0, i.cashRate);
      const dividends = s.gia * i.giaYield;
      const taxOn = (taxed: number, gain: number): number => {
        const income = (fixed + taxed + interest + dividends) / k;
        const gains = gain / k;
        if (income <= p.personalAllowance && gains <= p.cgtAnnualExemptAmount) return 0;
        const [pensions, savings, paid, gained] = [toMinor((fixed + taxed) / k), toMinor(interest / k), toMinor(dividends / k), toMinor(gains)];
        const alone = savings === 0 && paid === 0 && gained === 0;
        let due = alone ? known[t]?.get(pensions) : undefined;
        if (due === undefined) {
          const r = computeTax({ ty, scottish: i.scottish, nonSavings: { employment: 0, pensions: fromMinor(pensions) }, savings: fromMinor(savings), dividends: fromMinor(paid), ...(gained > 0 ? { gains: { gains: fromMinor(gained), losses: 0 } } : {}) });
          due = r.incomeTaxDue + (r.capitalGains?.tax ?? 0);
          if (alone) (known[t] ??= new Map()).set(pensions, due);
        }
        return due * k;
      };

      const plain = (from: 'cash' | 'isa' | 'lisa'): Step => ({
        cap: s[from],
        taxable: false,
        draw: (x) => ({ cash: x, taxed: 0, gain: 0 }),
        take: (x) => {
          s[from] -= x;
          sources[from === 'cash' ? 'cash' : 'isa'] += x;
        },
      });
      const gia = (exemptOnly: boolean): Step => {
        const ratio = s.gia > 0 ? Math.max(0, (s.gia - giaCost) / s.gia) : 0;
        return {
          cap: exemptOnly && ratio > 0 ? Math.min(s.gia, (p.cgtAnnualExemptAmount * k) / ratio) : s.gia,
          taxable: ratio > 0,
          draw: (x) => ({ cash: x, taxed: 0, gain: x * ratio }),
          take: (x) => {
            giaCost -= x * (1 - ratio);
            s.gia -= x;
            sources.gia += x;
          },
        };
      };
      const shareFree = p.pensionTaxFreeShare;
      // The untouched pension that can be drawn on: none while it is shut. What is in drawdown went there
      // while it was open, so it still pays (docs/UK_RULES.md, "Normal minimum pension age").
      const untouched = () => (reachable ? s.pot : 0);
      /** Tax-free cash from `x` of the untouched pension. */
      const free = (x: number) => Math.min(x * shareFree, allowanceLeft());
      /** The most of the untouched pension that leaves `room` of taxed income. */
      const grossFor = (room: number) => {
        const even = room / (1 - shareFree);
        return even * shareFree <= allowanceLeft() ? even : room + allowanceLeft();
      };
      // Each withdrawal is part tax-free, part taxed.
      const eachWithdrawal = (room: number): Step => ({
        cap: Math.min(untouched(), grossFor(room)),
        taxable: true,
        draw: (x) => ({ cash: x, taxed: x - free(x), gain: 0 }),
        take: (x) => {
          const f = free(x);
          lumpSum += f;
          s.pot -= x;
          sources.pensionTaxFree += f;
          sources.pensionTaxed += x - f;
        },
      });
      // Flexi-access drawdown, a part at a time: taxed income from the drawdown pot, filled by moving
      // pension into it, whose tax-free part is paid out.
      const fromDrawdown = (room: number): Step => {
        const moved = (x: number) => (x <= s.drawdown ? 0 : Math.min(untouched(), grossFor(x - s.drawdown)));
        return {
          cap: Math.min(room, s.drawdown + untouched() - free(untouched())),
          taxable: true,
          draw: (x) => ({ cash: x + free(moved(x)), taxed: x, gain: 0 }),
          take: (x) => {
            const m = moved(x);
            const f = free(m);
            lumpSum += f;
            s.pot -= m;
            s.drawdown = Math.max(0, s.drawdown + m - f - x);
            sources.pensionTaxFree += f;
            sources.pensionTaxed += x;
          },
        };
      };
      const taxFreeOnly = (): Step => ({
        cap: free(untouched()),
        taxable: false,
        draw: (x) => ({ cash: x, taxed: 0, gain: 0 }),
        take: (x) => {
          const m = Math.min(s.pot, x / shareFree);
          lumpSum += x;
          s.pot -= m;
          s.drawdown += m - x;
          sources.pensionTaxFree += x;
        },
      });
      const toAllowance = () => Math.max(0, p.personalAllowance * k - fixed - sources.pensionTaxed);
      const toHigher = () => Math.max(0, (p.personalAllowance + basicTop(p, i.scottish)) * k - fixed - interest - dividends - sources.pensionTaxed);
      const pension = (room: () => number): (() => Step)[] =>
        i.taxFree === 'each-withdrawal' ? [() => eachWithdrawal(room())] : [() => fromDrawdown(Math.min(room(), toAllowance())), taxFreeOnly, () => fromDrawdown(room())];
      const saved: (() => Step)[] = [() => gia(true), () => plain('cash'), () => gia(false), () => plain('isa'), ...(date >= ages.lisaFrom ? [() => plain('lisa')] : [])];
      const everything = () => Infinity;
      const plan: (() => Step)[] =
        i.order === 'basic-band'
          ? [...pension(toHigher), ...saved, ...pension(everything)]
          : i.order === 'allowance'
            ? [...(i.taxFree === 'phased' ? [() => fromDrawdown(toAllowance())] : pension(toAllowance)), ...saved, ...pension(everything)]
            : i.order === 'isa-first'
              ? [...saved, ...pension(everything)]
              : [...pension(everything), ...saved];

      let inHand = fixed;
      let taxed = 0;
      let gain = 0;
      tax = taxOn(0, 0);
      for (const make of plan) {
        if (inHand - tax >= target - tolerance) break;
        const step = make();
        if (!(step.cap > 0.005)) continue;
        const over = (y: number) => {
          const d = step.draw(y);
          return inHand + d.cash - (step.taxable ? taxOn(taxed + d.taxed, gain + d.gain) : tax) - target;
        };
        const x = amountFor(over, step.cap, inHand - tax - target, tolerance);
        const d = step.draw(x);
        step.take(x);
        inHand += d.cash;
        taxed += d.taxed;
        gain += d.gain;
        if (step.taxable) tax = taxOn(taxed, gain);
      }
      const left = inHand - tax - target;
      if (left < -Math.max(1, tolerance)) shortfall = -left;
      else if (left > tolerance) s.cash += left;
      if (shortfall > 0 && shortAge === null) shortAge = age;
      taxToday += tax / deflator;
    }

    // What is left grows for the year; what is paid in each month grows from the month it arrives.
    const g = growthOf(t);
    const cashGrowth = 1 + i.cashRate;
    const paying = !retired;
    const each = (factor: number) => {
      const m = Math.pow(factor, 1 / 12);
      let sum = 0;
      let f = 1;
      for (let n = 0; n < 12; n++) sum += f *= m;
      return sum;
    };
    const paid = paying ? Math.pow(1 + i.contributionGrowth, t) : 0;
    const invested = paying ? each(g) * paid : 0;
    const lisaRoom = date < ages.lisaPaymentsEnd ? Math.min(i.payLisa * paid, p.lisaAllowance / 12) : 0;
    const yielded = s.gia * i.giaYield;
    s.cash = s.cash * cashGrowth + (paying ? i.payCash * each(cashGrowth) * paid : 0);
    s.isa = s.isa * g + i.payIsa * invested;
    s.lisa = s.lisa * g + (paying ? lisaRoom * (1 + p.lisaBonusRate) * each(g) : 0);
    s.gia = s.gia * g + i.payGia * invested;
    // Dividends are reinvested, so they and what is paid in are part of what the holdings cost.
    giaCost = Math.min(s.gia, giaCost + yielded + (paying ? i.payGia * 12 * paid : 0));
    s.pot = s.pot * g + i.payPension * invested;
    s.drawdown *= g;
    const locked = shortfall > 0 && !reachable && s.pot > 1;
    years.push({
      age,
      date,
      deflator,
      phase: !retired ? 'working' : statePensionShare > 0 ? 'state-pension' : reachable || sources.pensionTaxed > 0 ? 'pension' : 'bridge',
      target,
      sources,
      tax,
      shortfall,
      locked,
      close: { cash: s.cash, isa: s.isa, lisa: s.lisa, gia: s.gia, pension: s.pot + s.drawdown },
      inDrawdown: s.drawdown,
      lumpSumLeft: allowanceLeft(),
    });
  }
  const last = years.at(-1);
  return { open, years, shortAge, taxToday, leftToday: last ? totalOf(last.close) / (last.deflator * (1 + i.inflation)) : totalOf(open) };
}

/** The central path: every year at the median return, after charges. */
export function drawdownPath(i: DrawdownInputs, ctx: DrawdownContext): DrawdownPath {
  const { m } = logParams(i.expectedReturn, i.volatility);
  const g = Math.exp(m) * (1 - i.fee);
  const ages = drawdownAges(i.age, ctx, i.retireAge);
  return walk(i, ages, planYears(i, ctx, ages), () => g, 0.005);
}

/** mulberry32: small, seeded and the same on every machine. */
export function seededRandom(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normalFrom = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());

/** Fixed, so the same plan always shows the same range. */
export const DRAWDOWN_SEED = 20_260_406;
export const DRAWDOWN_PATHS = 400;
/** How close, in pounds, a simulated year is funded: well inside what a path's growth moves it by. */
const RANGE_TOLERANCE = 1;

export interface DrawdownRange {
  paths: number;
  /** The total held at each age from today's to the plan's end, in today's money. */
  bands: { age: number; p10: number; p50: number; p90: number }[];
  /** Share of the paths that met the spending in full every year. */
  survival: number;
  /** Of every path, the age 10%, 50% and 90% had first fallen short by; null where that many never do. */
  shortBy: { p10: number | null; p50: number | null; p90: number | null };
}

const quantile = (sorted: readonly number[], q: number): number => {
  if (!sorted.length) return 0;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  return sorted[lo]! + (sorted[Math.min(sorted.length - 1, lo + 1)]! - sorted[lo]!) * (at - lo);
};

/**
 * The range: seeded paths, each year's growth lognormal with the portfolio's mean and volatility, the
 * mean itself drawn once a path for its uncertainty (the projection model's δ, FORMULAS.md §6).
 */
export function drawdownRange(i: DrawdownInputs, ctx: DrawdownContext, opts: { paths?: number; seed?: number } = {}): DrawdownRange {
  const paths = opts.paths ?? DRAWDOWN_PATHS;
  const random = seededRandom(opts.seed ?? DRAWDOWN_SEED);
  const ages = drawdownAges(i.age, ctx, i.retireAge);
  const calendar = planYears(i, ctx, ages);
  const T = calendar.length;
  const known: Map<number, number>[] = [];
  const totals: number[][] = Array.from({ length: T + 1 }, () => []);
  const short: number[] = [];
  for (let n = 0; n < paths; n++) {
    const { m, s2 } = logParams(Math.max(-0.99, i.expectedReturn + i.returnUncertainty * normalFrom(random)), i.volatility);
    const sd = Math.sqrt(s2);
    const growth = Array.from({ length: T }, () => Math.exp(m + sd * normalFrom(random)) * (1 - i.fee));
    const path = walk(i, ages, calendar, (t) => growth[t]!, RANGE_TOLERANCE, known);
    totals[0]!.push(totalOf(path.open));
    path.years.forEach((y, t) => totals[t + 1]!.push(totalOf(y.close) / (y.deflator * (1 + i.inflation))));
    if (path.shortAge !== null) short.push(path.shortAge);
  }
  short.sort((a, b) => a - b);
  const by = (q: number) => short[Math.max(0, Math.ceil(q * paths) - 1)] ?? null;
  return {
    paths,
    bands: totals.map((list, t) => {
      list.sort((a, b) => a - b);
      return { age: i.age + t, p10: quantile(list, 0.1), p50: quantile(list, 0.5), p90: quantile(list, 0.9) };
    }),
    survival: paths ? 1 - short.length / paths : 1,
    shortBy: { p10: by(0.1), p50: by(0.5), p90: by(0.9) },
  };
}

/** The central path under each order, the rest of the plan the same. */
export function compareOrders(i: DrawdownInputs, ctx: DrawdownContext): { order: DrawOrder; path: DrawdownPath }[] {
  return DRAW_ORDERS.map((order) => ({ order, path: drawdownPath({ ...i, order }, ctx) }));
}
