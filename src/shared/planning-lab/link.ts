// A planning scenario as an address (docs/FORMULAS.md §23, "Links"): each tab's inputs as short query
// parameters, so a scenario can be kept as a bookmark or sent, with nothing stored. What a parameter
// says is checked against its field's bounds; anything else is ignored, and the field keeps its value.
//
// The page's own address holds only what you changed. "Copy scenario link" holds the whole tab, so it
// opens the same wherever it is opened. Neither ever holds a name or a date of birth.

import { isISODate, type ISODate } from '../dates';
import { DEBT_KINDS, type Debt, type DebtInputs, type DebtKind } from './debt';
import { PAYABLE_AGE } from '../enums';
import { increaseCode, increaseOfCode, matchesInflation } from '../pension-increases';
import { DRAW_ORDERS, TAX_FREE_STYLES, type DrawdownInputs, type SchemePension } from './drawdown';
import type { LisaInputs } from './lisa';
import { CARRY_YEARS, inTaxYear, PENSION_METHODS, PLANNING_TAX_YEARS, STUDENT_LOAN_CHOICES, withOtherCarry, type TaxInputs } from './tax';

export const PLANNING_TABS = ['tax', 'drawdown', 'lisa', 'debt'] as const;
export type PlanningTab = (typeof PLANNING_TABS)[number];
export const isPlanningTab = (v: string | null): v is PlanningTab => (PLANNING_TABS as readonly string[]).includes(v ?? '');

export interface PlanningInputs {
  tax: TaxInputs;
  drawdown: DrawdownInputs;
  lisa: LisaInputs;
  debt: DebtInputs;
}

/** The largest amount a field takes: enough for anyone's, and small enough that no sum loses a penny. */
export const MAX_AMOUNT = 100_000_000;

interface Field<V> {
  param: string;
  write(v: V): string;
  /** Undefined when the text is not a value the field takes. */
  read(text: string): V | undefined;
}

const tidy = (n: number, dp: number) => String(Number(n.toFixed(dp)));
const number = (text: string, min: number, max: number): number | undefined => {
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) return undefined;
  const n = Number(text);
  return n >= min && n <= max ? n : undefined;
};
const money = (param: string): Field<number> => ({
  param,
  write: (v) => tidy(v, 2),
  read: (t) => {
    const n = number(t, 0, MAX_AMOUNT);
    return n === undefined ? undefined : Math.round(n * 100) / 100;
  },
});
/** A decimal rate, written as its percentage: 0.055 is "5.5". */
const rate = (param: string, min: number, max: number): Field<number> => ({
  param,
  write: (v) => tidy(v * 100, 4),
  read: (t) => {
    const n = number(t, min * 100, max * 100);
    return n === undefined ? undefined : Number((n / 100).toFixed(6));
  },
});
const whole = (param: string, min: number, max: number): Field<number> => ({
  param,
  write: (v) => String(v),
  read: (t) => {
    const n = number(t, min, max);
    return n !== undefined && Number.isInteger(n) ? n : undefined;
  },
});
/** An amount that may be all of another: null, written "all". */
const moneyOrAll = (param: string): Field<number | null> => ({ param, write: (v) => (v === null ? 'all' : money(param).write(v)), read: (t) => (t === 'all' ? null : money(param).read(t)) });
const flag = (param: string): Field<boolean> => ({ param, write: (v) => (v ? '1' : '0'), read: (t) => (t === '1' ? true : t === '0' ? false : undefined) });
const oneOf = <V extends string | number>(param: string, values: readonly V[]): Field<V> => ({ param, write: String, read: (t) => values.find((v) => String(v) === t) });
const day = (param: string): Field<ISODate> => ({ param, write: String, read: (t) => (isISODate(t) ? t : undefined) });
const amounts = (param: string, count: number): Field<number[]> => ({
  param,
  write: (v) => v.map((n) => tidy(n, 2)).join('_'),
  read: (t) => {
    const parts = t.split('_').map((x) => number(x, 0, MAX_AMOUNT));
    return parts.length === count && parts.every((x) => x !== undefined) ? parts : undefined;
  },
});
/** "2022_500~2025_10000": amounts by tax year (its first calendar year), each year once. */
const byYear = (param: string, years: readonly number[]): Field<Record<number, number> | undefined> => ({
  param,
  write: (v) => Object.entries(v ?? {}).map(([year, n]) => `${year}_${tidy(n, 2)}`).join('~') || 'none',
  read: (t) => {
    if (t === 'none') return {};
    const out: Record<number, number> = {};
    for (const part of t.split('~')) {
      const [year, amount, ...rest] = part.split('_');
      const y = years.find((x) => String(x) === year);
      const n = number(amount ?? '', 0, MAX_AMOUNT);
      if (y === undefined || n === undefined || rest.length || y in out) return undefined;
      out[y] = n;
    }
    return out;
  },
});

const KIND_CODE: Record<DebtKind, string> = { mortgage: 'm', 'credit-card': 'c', loan: 'l' };
export const DEBT_KIND_LABELS: Record<DebtKind, string> = { mortgage: 'Mortgage', 'credit-card': 'Credit card', loan: 'Loan' };
/** More debts than this in an address are left out. */
const MAX_DEBTS = 12;

/** "m_184000_4.5_1020_3_10_2028-06-30": kind, owed, rate %, payment (empty when not known), charge %, free %, the day the charge ends. */
const writeDebt = (d: Debt) => [KIND_CODE[d.kind], tidy(d.balance, 2), tidy(d.rate * 100, 4), d.payment === null ? '' : tidy(d.payment, 2), tidy(d.ercRate * 100, 4), tidy(d.ercFree * 100, 4), ...(d.ercUntil ? [d.ercUntil] : [])].join('_');
function readDebt(text: string): Omit<Debt, 'name'> | undefined {
  const [code, balance, yearly, payment, ercRate, ercFree, until, ...rest] = text.split('_');
  const kind = DEBT_KINDS.find((k) => KIND_CODE[k] === code);
  const n = [number(balance ?? '', 0, MAX_AMOUNT), number(yearly ?? '', 0, 100), payment === '' ? 0 : number(payment ?? '', 0, MAX_AMOUNT), number(ercRate ?? '', 0, 100), number(ercFree ?? '', 0, 100)];
  if (!kind || rest.length || n.some((x) => x === undefined) || (until !== undefined && !isISODate(until))) return undefined;
  const pct = (v: number) => Number((v / 100).toFixed(6));
  return { kind, balance: n[0]!, rate: pct(n[1]!), payment: payment === '' ? null : n[2]!, ercRate: pct(n[3]!), ercFree: pct(n[4]!), ...(until ? { ercUntil: until } : {}) };
}
/** Debts, one after another. An address says what kind each is, never its name: names come back from your own data, else the kind. */
const debtList: Field<Debt[]> = {
  param: 'debts',
  write: (v) => (v.length ? v.map(writeDebt).join('~') : 'none'),
  read: (t) => {
    if (t === 'none') return [];
    const list = t.split('~').slice(0, MAX_DEBTS).map(readDebt);
    return list.every((d) => d !== undefined) ? list.map((d) => ({ name: '', ...d })) : undefined;
  },
};

const SCHEME_NAME = 'Final-salary pension';
/** More schemes than this in an address are left out: more than anyone has, as one left out is income lost from the plan. */
const MAX_SCHEMES = 100;
/** How a scheme's pension rises before and after it is paid, when either is not simply with inflation: "_c5-0_c2.5-0". */
const writeRises = (p: SchemePension) => (matchesInflation(p.revaluation) && matchesInflation(p.increases) ? '' : `_${increaseCode(p.revaluation)}_${increaseCode(p.increases)}`);
/** Undefined when they are not two rules. One that matches inflation is left out, as in a plan. */
function readRises(codes: readonly string[]): Pick<SchemePension, 'revaluation' | 'increases'> | undefined {
  if (!codes.length) return {};
  const [revaluation, increases] = codes.map(increaseOfCode);
  if (codes.length !== 2 || !revaluation || !increases) return undefined;
  return { ...(matchesInflation(revaluation) ? {} : { revaluation }), ...(matchesInflation(increases) ? {} : { increases }) };
}
/** "7250_60~4600_65_c5-0_f3": what each final-salary pension pays a year, from what age, and how it rises. Never its name, as with debts. */
const schemeList: Field<SchemePension[]> = {
  param: 'dbs',
  write: (v) => v.map((p) => `${tidy(p.annual, 2)}_${p.age}${writeRises(p)}`).join('~') || 'none',
  read: (t) => {
    if (t === 'none') return [];
    const list = t.split('~').slice(0, MAX_SCHEMES).map((part) => {
      const [annual, age, ...codes] = part.split('_');
      const rises = readRises(codes);
      const [a, from] = [number(annual ?? '', 0, MAX_AMOUNT), number(age ?? '', PAYABLE_AGE.min, PAYABLE_AGE.max)];
      return a === undefined || from === undefined || !Number.isInteger(from) || !rises ? undefined : { name: '', annual: Math.round(a * 100) / 100, age: from, ...rises };
    });
    return list.every((p) => p !== undefined) ? list : undefined;
  },
};

type Spec<T> = { [K in keyof T]-?: Field<T[K]> };

const TAX: Spec<TaxInputs> = {
  taxYear: oneOf('year', PLANNING_TAX_YEARS),
  scottish: flag('scot'),
  pay: money('pay'),
  interest: money('int'),
  ukDividends: money('div'),
  foreignDividends: money('fdiv'),
  foreignTax: money('ftax'),
  foreignTaxCredit: moneyOrAll('fcred'),
  property: money('rent'),
  selfEmployment: money('self'),
  pensionIncome: money('pinc'),
  other: money('other'),
  pension: money('pen'),
  pensionMethod: oneOf('how', PENSION_METHODS),
  employerPension: money('emp'),
  giftAid: money('gift'),
  studentLoan: oneOf('loan', STUDENT_LOAN_CHOICES),
  postgraduateLoan: flag('pg'),
  children: whole('kids', 0, 12),
  carryForward: amounts('cf', 3),
  otherCarryForward: byYear('cfo', CARRY_YEARS),
  flexiblyAccessed: flag('mpaa'),
};
const DRAWDOWN: Spec<DrawdownInputs> = {
  age: whole('age', 18, 100),
  retireAge: whole('stop', 18, 100),
  toAge: whole('to', 19, 110),
  spending: money('spend'),
  cash: money('cash'),
  isa: money('isa'),
  lisa: money('lisa'),
  gia: money('gia'),
  giaCost: money('giacost'),
  pension: money('pot'),
  payCash: money('pcash'),
  payIsa: money('pisa'),
  payLisa: money('plisa'),
  payGia: money('pgia'),
  payPension: money('ppot'),
  giaYield: rate('yield', 0, 0.2),
  statePension: money('sp'),
  schemePensions: schemeList,
  otherPension: money('db'),
  otherPensionAge: whole('dbage', PAYABLE_AGE.min, PAYABLE_AGE.max),
  lumpSumTaken: money('lsa'),
  order: oneOf('order', DRAW_ORDERS),
  taxFree: oneOf('tfc', TAX_FREE_STYLES),
  bands: oneOf('bands', ['inflation', 'frozen'] as const),
  scottish: flag('scot'),
  expectedReturn: rate('ret', -0.2, 0.3),
  returnUncertainty: rate('retsd', 0, 0.2),
  volatility: rate('vol', 0, 1),
  fee: rate('fee', 0, 0.1),
  cashRate: rate('crate', 0, 0.25),
  inflation: rate('cpi', -0.05, 0.2),
  contributionGrowth: rate('cgrow', -0.1, 0.3),
  statePensionGrowth: rate('spgrow', -0.05, 0.2),
};
const LISA: Spec<LisaInputs> = {
  balance: money('value'),
  paidIn: money('paid'),
  bonus: money('bonus'),
  paying: money('more'),
  price: money('price'),
  buyOn: day('buy'),
  age: whole('age', 18, 100),
  expectedReturn: rate('ret', -0.2, 0.3),
  volatility: rate('vol', 0, 1),
  fee: rate('fee', 0, 0.1),
  inflation: rate('cpi', -0.05, 0.2),
  priceGrowth: rate('hpi', -0.2, 0.3),
};
const DEBT: Spec<DebtInputs> = {
  debts: debtList,
  extra: money('extra'),
  isaReturn: rate('ret', -0.2, 0.3),
  isaLow: rate('low', -0.5, 0.3),
  isaHigh: rate('high', -0.2, 0.5),
  isaVolatility: rate('vol', 0, 1),
  isaFee: rate('fee', 0, 0.1),
  cash: money('cash'),
  income: money('in'),
  spending: money('out'),
  essential: money('need'),
  incomeDrop: rate('drop', 0, 1),
  rateRise: rate('rise', 0, 0.2),
};
const SPECS: { [T in PlanningTab]: Spec<PlanningInputs[T]> } = { tax: TAX, drawdown: DRAWDOWN, lisa: LISA, debt: DEBT };

const fieldsOf = (tab: PlanningTab) => Object.entries(SPECS[tab]) as [string, Field<unknown>][];

/** What a tab starts from: for tax, in the tax year asked for. */
function startOf<T extends PlanningTab>(tab: T, from: PlanningInputs[T], year: TaxInputs['taxYear'] | undefined): PlanningInputs[T] {
  return tab === 'tax' && year !== undefined ? (inTaxYear(from as TaxInputs, year, from as TaxInputs) as PlanningInputs[T]) : from;
}

/**
 * A tab's inputs as query parameters: all of them, or, with `from`, only those that differ from it.
 */
export function encodeScenario<T extends PlanningTab>(tab: T, inputs: PlanningInputs[T], from?: PlanningInputs[T]): URLSearchParams {
  const out = new URLSearchParams({ tab });
  const start = from && startOf(tab, from, (inputs as TaxInputs).taxYear);
  for (const [key, f] of fieldsOf(tab)) {
    const text = f.write(inputs[key as keyof PlanningInputs[T]]);
    // The tax year is what the rest starts from, so it is compared with the first one.
    const was = key === 'taxYear' ? from : start;
    if (!was || f.write(was[key as keyof PlanningInputs[T]]) !== text) out.set(f.param, text);
  }
  // Other income is never sent without the pensions received: alone, it is an older address's total of the two.
  if (out.has(TAX.other.param) && tab === 'tax') out.set(TAX.pensionIncome.param, TAX.pensionIncome.write((inputs as TaxInputs).pensionIncome));
  // Nor other pensions' total without the schemes: alone, it is an older address's total of them all.
  if (out.has(DRAWDOWN.otherPension.param) && tab === 'drawdown') out.set(schemeList.param, schemeList.write((inputs as DrawdownInputs).schemePensions));
  return out;
}

/** A tab's inputs from an address, over the values it starts from. What the address does not say, or says wrongly, stays as it was. */
export function decodeScenario<T extends PlanningTab>(tab: T, params: URLSearchParams, defaults: PlanningInputs[T]): PlanningInputs[T] {
  if (params.has('tab') && params.get('tab') !== tab) return { ...defaults };
  const out = { ...startOf(tab, defaults, TAX.taxYear.read(params.get(TAX.taxYear.param) ?? '')) };
  for (const [key, f] of fieldsOf(tab)) {
    const text = params.get(f.param);
    const v = text === null ? undefined : f.read(text);
    if (v !== undefined) (out as unknown as Record<string, unknown>)[key] = v;
  }
  if (tab === 'tax') {
    const i = out as TaxInputs;
    // An address made before pensions had a field of their own has them in its other income: yours are not added to it.
    if (TAX.other.read(params.get(TAX.other.param) ?? '') !== undefined && TAX.pensionIncome.read(params.get(TAX.pensionIncome.param) ?? '') === undefined) i.pensionIncome = 0;
    // An address that says what other years left says it of all of them: one it does not name left nothing.
    const others = TAX.otherCarryForward.read(params.get(TAX.otherCarryForward.param) ?? '');
    if (others) return withOtherCarry(i, (year) => others[year] ?? 0, defaults as TaxInputs) as PlanningInputs[T];
  }
  if (tab === 'drawdown') {
    const [i, own] = [out as DrawdownInputs, (defaults as DrawdownInputs).schemePensions];
    // An address made before schemes had ages of their own gives one total for them all. It has to be one that can
    // be read: a total that is not an amount is ignored, and schemes that cannot be read are not added to a total.
    const says = (f: Field<unknown>) => f.read(params.get(f.param) ?? '') !== undefined;
    if (says(DRAWDOWN.otherPension) && !says(schemeList)) i.schemePensions = [];
    i.schemePensions = i.schemePensions.map((p, n) => (p.name ? p : { ...p, name: own[n]?.name ?? SCHEME_NAME }));
  }
  if (tab === 'debt') {
    const own = (defaults as DebtInputs).debts;
    (out as DebtInputs).debts = (out as DebtInputs).debts.map((d, n) => (d.name ? d : { ...d, name: own[n]?.kind === d.kind ? own[n].name : DEBT_KIND_LABELS[d.kind] }));
  }
  return out;
}
