// What the goal, budget and balance editors send, from the text typed in their amount fields: with
// commas or a pound sign, as an amount is copied from a statement ("1,250.00", "£1,250"). All three
// read an amount by the one rule here (`amountOf`).

import { PAYABLE_AGE, PENSION_INCREASE_RATE } from '../../shared/enums';
import { INCREASE_PRESETS, increaseCode, increaseOfCode, rateOfPercent, ratePercent } from '../../shared/pension-increases';
import type { Budget, Goal, PensionIncrease } from '../../shared/schema';
import { parseTaxYear } from '../../shared/uk';
import { plainMinus } from './format';
import { percentOf } from './percent';

/** Whole pounds with no separators, or in threes by commas (or spaces, as some statements print them); then up to two digits of pence. */
const AMOUNT = /^(?=\.?\d)(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:\s\d{3})+)?(?:\.\d{0,2})?$/;

/**
 * The amount typed in a field: undefined when it is empty, null when the text is not one. A comma in
 * the wrong place ("12,34") or a part of a penny ("1.234") is a slip to put right, never guessed at.
 * A minus, typed or as a document prints it ("−120.50"), is read only in a field that can be owed.
 */
export function amountOf(text: string, { signed = false }: { signed?: boolean } = {}): number | undefined | null {
  const t = plainMinus(text.trim());
  if (!t) return undefined;
  const digits = t.replace(signed ? /^(?:-\s?£?|£\s?-?)\s?/ : /^£\s?/, '');
  if (!AMOUNT.test(digits)) return null;
  const n = Number(digits.replace(/[,\s]/g, ''));
  if (!Number.isFinite(n)) return null;
  return t.slice(0, t.length - digits.length).includes('-') && n ? -n : n;
}

export const NOT_AN_AMOUNT = 'Not an amount: use pounds and pence, such as 1,250.50';
export const NOT_NEGATIVE = 'This cannot be negative';

/** What is wrong with the text in an amount field; undefined when nothing is. An empty one is not wrong, only empty. */
export function amountError(text: string, { signed }: { signed?: boolean } = {}): string | undefined {
  if (amountOf(text, { signed }) !== null) return undefined;
  return amountOf(text, { signed: true }) === null ? NOT_AN_AMOUNT : NOT_NEGATIVE;
}

/** An amount over nothing; undefined when the text is not one. */
export const positiveAmount = (text: string): number | undefined => amountOf(text) || undefined;

/** The age a final-salary pension is paid from, as typed: undefined when empty, null when it is not one it can be. */
export function payableAgeOf(text: string): number | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  const n = /^[1-9]\d{1,2}$/.test(t) ? Number(t) : 0;
  return n >= PAYABLE_AGE.min && n <= PAYABLE_AGE.max ? n : null;
}
export const NOT_A_PAYABLE_AGE = `A whole number from ${PAYABLE_AGE.min} to ${PAYABLE_AGE.max}, such as 65`;

/** A final-salary pension's rule as its form has it: one of the usual ones by its code, '' when not said, or one with rates typed beside it. */
export interface IncreaseDraft {
  choice: string;
  rate: string;
  cap: string;
  floor: string;
}
const typed = (v: number | undefined) => (v === undefined ? '' : ratePercent(v));

export function increaseDraft(rule: PensionIncrease | undefined): IncreaseDraft {
  const code = rule ? increaseCode(rule) : '';
  const usual = !rule || INCREASE_PRESETS.some((p) => increaseCode(p) === code);
  return {
    choice: usual ? code : rule.rule === 'fixed' ? 'fixed' : 'capped',
    rate: rule?.rule === 'fixed' && !usual ? typed(rule.rate) : '',
    cap: rule?.rule === 'inflation_capped' && !usual ? typed(rule.cap) : '',
    // A new cap starts at never falling, as schemes do.
    floor: rule?.rule === 'inflation_capped' && !usual ? typed(rule.floor) : '0',
  };
}

const NOT_A_RISE = `A percentage from ${PENSION_INCREASE_RATE.min} to ${PENSION_INCREASE_RATE.max * 100}, such as 2.5`;
/** What is wrong with each rate typed. One that is only missing is not an error yet, but there is no rule until it is there. */
export function increaseErrors(d: IncreaseDraft): { rate?: string; cap?: string; floor?: string } {
  const bad = (text: string) => {
    const n = percentOf(text);
    return n === null || (n !== undefined && n > PENSION_INCREASE_RATE.max * 100) ? NOT_A_RISE : undefined;
  };
  if (d.choice === 'fixed') return { rate: bad(d.rate) };
  if (d.choice !== 'capped') return {};
  const [cap, floor] = [percentOf(d.cap), percentOf(d.floor)];
  return { cap: bad(d.cap), floor: bad(d.floor) ?? (typeof cap === 'number' && typeof floor === 'number' && floor > cap ? 'This cannot be more than the cap' : undefined) };
}

/** The rule to keep: undefined when none is said, null while what is typed is not one. */
export function increaseOf(d: IncreaseDraft): PensionIncrease | undefined | null {
  if (!d.choice) return undefined;
  if (d.choice !== 'fixed' && d.choice !== 'capped') return increaseOfCode(d.choice) ?? null;
  if (Object.values(increaseErrors(d)).some(Boolean) || percentOf(d.choice === 'fixed' ? d.rate : d.cap) === undefined) return null;
  // Read from the digits typed, so a rate saved with more of them than usual comes back as it was.
  const share = (text: string) => rateOfPercent(text.replace(/%\s*$/, '').trim());
  return d.choice === 'fixed' ? { rule: 'fixed', rate: share(d.rate) } : { rule: 'inflation_capped', cap: share(d.cap), ...(d.floor.trim() ? { floor: share(d.floor) } : {}) };
}

export type BudgetDraft = { category: string; monthly: string; notes?: string };
/** The category of the budget for all spending, which has none. */
export const ALL_SPENDING = '*';

/** The budgets to save; null while one has no amount. */
export function budgetsOf(rows: BudgetDraft[]): Pick<Budget, 'category' | 'monthly' | 'notes'>[] | null {
  const out = rows.map((r) => ({ ...(r.category !== ALL_SPENDING ? { category: r.category } : {}), monthly: positiveAmount(r.monthly) ?? 0, ...(r.notes ? { notes: r.notes } : {}) }));
  return out.every((b) => b.monthly > 0) ? out : null;
}

export type GoalDraft = { id: string; name: string; kind: NonNullable<Goal['kind']>; amount: string; months: string; price: string; date: string; accountIds: string[]; notes: string; createdAt?: string };

/** What a goal's amounts are when saved; null while one it needs is missing, or its home's price is no amount. */
export function goalAmountsOf(r: Pick<GoalDraft, 'kind' | 'amount' | 'months' | 'price'>): Pick<Goal, 'targetAmount' | 'months' | 'propertyPrice'> | null {
  if (r.kind === 'emergency-fund') return Number(r.months) >= 1 ? { months: Number(r.months) } : null;
  const targetAmount = positiveAmount(r.amount);
  if (!targetAmount) return null;
  if (r.kind !== 'home-deposit' || !r.price.trim()) return { targetAmount };
  const propertyPrice = positiveAmount(r.price);
  return propertyPrice ? { targetAmount, propertyPrice } : null;
}

/** What is wrong with a goal's amounts, to say at each field: anything typed that `goalAmountsOf` refuses. */
export function goalErrorsOf(r: Pick<GoalDraft, 'kind' | 'amount' | 'price'>): { amount?: string; price?: string } {
  if (r.kind === 'emergency-fund') return {};
  const wrong = (text: string, what: string) => {
    const n = amountOf(text, { signed: true });
    return n === null ? NOT_AN_AMOUNT : n !== undefined && n <= 0 ? `${what} must be more than £0` : undefined;
  };
  const [amount, price] = [wrong(r.amount, 'The amount'), r.kind === 'home-deposit' ? wrong(r.price, 'The home’s price') : undefined];
  return { ...(amount ? { amount } : {}), ...(price ? { price } : {}) };
}

export const NOT_A_TAX_YEAR = 'Not a tax year: use one such as 2025/26';

/**
 * What a tax figure added by hand is saved with (Settings → Tax documents); null while either is missing or
 * is no such thing. A year that is none ("2025/27") would keep the figure out of every return, unsaid.
 */
export function taxFigureOf(r: { amount: string; taxYear: string }): { amount: number; taxYear: string } | null {
  const [amount, taxYear] = [amountOf(r.amount, { signed: true }), r.taxYear.trim()];
  return typeof amount === 'number' && parseTaxYear(taxYear)?.label === taxYear ? { amount, taxYear } : null;
}

/** What is wrong with them, to say at each field: nothing of one still empty. */
export function taxFigureErrorsOf(r: { amount: string; taxYear: string }): { amount?: string; taxYear?: string } {
  const [amount, year] = [amountError(r.amount, { signed: true }), r.taxYear.trim()];
  return { ...(amount ? { amount } : {}), ...(year && parseTaxYear(year)?.label !== year ? { taxYear: NOT_A_TAX_YEAR } : {}) };
}

/** The amounts of a balance recorded by hand; null while none is given, or one is no amount. */
export function balanceAmountsOf(r: { balance: string; contributions: string; annualIncome: string }): { balance: number; contributions?: number; annualIncome?: number } | null {
  const [balance, contributions, annualIncome] = [amountOf(r.balance, { signed: true }), amountOf(r.contributions), amountOf(r.annualIncome)];
  if (balance === null || contributions === null || annualIncome === null || (balance === undefined && annualIncome === undefined)) return null;
  return { balance: balance ?? 0, ...(contributions !== undefined ? { contributions } : {}), ...(annualIncome !== undefined ? { annualIncome } : {}) };
}

/** Exchange rates as typed, "USD=0.74, EUR=0.85"; null while any of it is not a rate, so none is left out unsaid ("USD=0,74"). */
export function exchangeRatesOf(text: string): Record<string, number> | null {
  const rates: Record<string, number> = {};
  for (const part of text.split(',').map((p) => p.trim())) {
    if (!part) continue;
    const m = /^([A-Z]{3})\s*=\s*(\d+\.?\d*|\.\d+)$/i.exec(part);
    if (!m || !(Number(m[2]) > 0)) return null;
    rates[m[1]!.toUpperCase()] = Number(m[2]);
  }
  return rates;
}
