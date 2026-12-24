// Planning Lab, Lifetime ISA (docs/FORMULAS.md §23, "Lifetime ISA"): what a LISA is worth to you when it
// goes on a first home at or under the price cap, on one over it (before and from the day Budget 2026's
// lower charge took effect), when it is taken out for anything else, and when it is kept to 60, beside the
// same money in an ISA with no bonus.
//
// Pure: the charges, the cap, the bonus and the ages are uk.ts's. The charge is on the whole
// withdrawal, growth included, to the penny.

import { addDays, addYears, diffDays, maxDate, minDate, type ISODate } from '../dates';
import { medianGrowth, monthly } from '../growth';
import { fromMinor, toMinor } from '../money';
import { ageOn, LISA_OVER_CAP_CHARGES, lisaRules, lisaWithdrawalChargeOn, taxYearOf, taxYearParams } from '../uk';

export interface LisaInputs {
  /** What it is worth today, what of it you paid in and the bonuses it has had. The rest is growth. */
  balance: number;
  paidIn: number;
  bonus: number;
  /** What you will go on paying in, a year (up to the year's limit), until you use it. */
  paying: number;
  /** The price of the home, on the day you buy it. */
  price: number;
  buyOn: ISODate;
  age: number;
  /** The LISA's investments, and the ISA's beside it: mean return a year before charges, volatility and charges. */
  expectedReturn: number;
  volatility: number;
  fee: number;
  inflation: number;
  /** How fast house prices rise a year. */
  priceGrowth: number;
}

export interface LisaContext {
  on: ISODate;
  dateOfBirth?: ISODate | undefined;
}

export type LisaOutcomeId = 'home-in-cap' | 'home-over-cap-before' | 'home-over-cap-after' | 'other' | 'sixty';

export interface LisaOutcome {
  id: LisaOutcomeId;
  /** The day it is taken out. */
  on: ISODate;
  value: number;
  chargeRate: number;
  charge: number;
  net: number;
  /** What the charge takes: the bonus with the growth on it first, then your own money with its growth. */
  bonusTaken: number;
  ownTaken: number;
  /** Your own money taken, as a share of it (with its growth). */
  ownTakenShare: number;
  /** The same payments in an ISA by then, without a bonus, and how much better or worse the LISA did. */
  isa: number;
  againstIsa: number;
}

export interface LisaResult {
  cap: number;
  /** The day the lower charge on a home over the cap starts. */
  lowerChargeFrom: ISODate;
  /** The day before it, for the charge that applied until then. */
  overCapBefore: number;
  overCapAfter: number;
  outcomes: LisaOutcome[];
  /** The one that fits the price and the date given. */
  applies: LisaOutcomeId;
  /** What going over the cap costs on the day you buy, and the price at which a home that much dearer has cost you the same as one at the cap. */
  capCost: number;
  breakEvenPrice: number;
  /** Today's price of a home that reaches the cap by the day you buy. */
  todayPriceAtCap: number;
  sixtyOn: ISODate;
  yearsToSixty: number;
  /** Kept to 60 in today's money, and what taking it out now and keeping the rest in an ISA to 60 would come to in the same money. */
  sixtyToday: number;
  outNowToday: number;
  /** Payments stop at 50. */
  paymentsEnd: ISODate;
  points: { date: ISODate; value: number; overCap: number; other: number; isa: number }[];
}

const MONTH_DAYS = 365.25 / 12;
/** A home is planned for at most this far ahead: past 60 for anyone who can hold one, and no further to work through. */
export const LISA_YEARS_AHEAD = 50;
const share = (minor: number, rate: number) => Math.round(minor * rate);

/** What a LISA, and the same payments in an ISA, come to on each of a list of days. */
function grow(i: LisaInputs, ctx: LisaContext, dateOfBirth: ISODate, to: ISODate): { lisa: number; isa: number; own: number; bonus: number } {
  const paymentsEnd = lisaRules(dateOfBirth, ctx.on).contributionsEnd!;
  const months = Math.max(0, Math.round(diffDays(ctx.on, to) / MONTH_DAYS));
  const paying = Math.max(0, Math.min(months, Math.round(diffDays(ctx.on, paymentsEnd) / MONTH_DAYS)));
  const p = taxYearParams(taxYearOf(ctx.on));
  const g = monthly((1 + medianGrowth(i.expectedReturn, i.volatility)) * (1 - i.fee) - 1);
  const each = Math.min(Math.max(0, i.paying), p.lisaAllowance) / 12;
  const known = i.paidIn + i.bonus;
  // The part of today's value that is your own money and its growth; the rest is the bonus and its growth.
  const ownShare = known > 0 ? i.paidIn / known : 1 / (1 + p.lisaBonusRate);
  let own = Math.max(0, i.balance) * ownShare;
  let bonus = Math.max(0, i.balance) - own;
  for (let m = 0; m < months; m++) {
    const c = m < paying ? each : 0;
    own = (own + c) * g;
    bonus = (bonus + c * p.lisaBonusRate) * g;
  }
  return { lisa: own + bonus, isa: own, own, bonus };
}

function outcome(id: LisaOutcomeId, on: ISODate, rate: number, v: ReturnType<typeof grow>): LisaOutcome {
  const value = toMinor(v.lisa);
  const own = Math.min(value, toMinor(v.own));
  const charge = share(value, rate);
  const bonusTaken = Math.min(charge, value - own);
  const ownTaken = charge - bonusTaken;
  const net = value - charge;
  const isa = toMinor(v.isa);
  return { id, on, value: fromMinor(value), chargeRate: rate, charge: fromMinor(charge), net: fromMinor(net), bonusTaken: fromMinor(bonusTaken), ownTaken: fromMinor(ownTaken), ownTakenShare: own > 0 ? ownTaken / own : 0, isa: fromMinor(isa), againstIsa: fromMinor(net - isa) };
}

export function lisaOutcomes(i: LisaInputs, ctx: LisaContext): LisaResult {
  const dateOfBirth = ctx.dateOfBirth && ageOn(ctx.dateOfBirth, ctx.on) === i.age ? ctx.dateOfBirth : addYears(ctx.on, -i.age);
  const rules = lisaRules(dateOfBirth, ctx.on);
  const buyOn = minDate(maxDate(i.buyOn, ctx.on), addYears(ctx.on, LISA_YEARS_AHEAD))!;
  const sixtyOn = maxDate(rules.penaltyFreeFrom, ctx.on)!;
  const cap = taxYearParams(taxYearOf(buyOn)).lisaPropertyPriceCap;
  const lowerChargeFrom = LISA_OVER_CAP_CHARGES[0]!.from;
  const [before, after] = [lisaWithdrawalChargeOn(addDays(lowerChargeFrom, -1), true), lisaWithdrawalChargeOn(maxDate(buyOn, lowerChargeFrom)!, true)];
  // From 60 there is no charge whatever it is for.
  const free = buyOn >= rules.penaltyFreeFrom!;
  const atPurchase = grow(i, ctx, dateOfBirth, buyOn);
  const atSixty = grow(i, ctx, dateOfBirth, sixtyOn);
  const outcomes = [
    outcome('home-in-cap', buyOn, 0, atPurchase),
    outcome('home-over-cap-before', buyOn, free ? 0 : before, atPurchase),
    outcome('home-over-cap-after', buyOn, free ? 0 : after, atPurchase),
    outcome('other', buyOn, free ? 0 : lisaWithdrawalChargeOn(buyOn), atPurchase),
    outcome('sixty', sixtyOn, 0, atSixty),
  ];
  const applies: LisaOutcomeId = i.price <= cap ? 'home-in-cap' : buyOn < lowerChargeFrom ? 'home-over-cap-before' : 'home-over-cap-after';
  const overCap = outcomes.find((o) => o.id === (buyOn < lowerChargeFrom ? 'home-over-cap-before' : 'home-over-cap-after'))!;
  const years = diffDays(ctx.on, buyOn) / 365.25;
  const yearsToSixty = Math.max(0, diffDays(ctx.on, sixtyOn) / 365.25);
  const deflator = Math.pow(1 + i.inflation, yearsToSixty);
  // Taken out today at the ordinary charge, and the rest left to grow in an ISA with nothing more paid in, against the LISA the same way.
  const still = { ...i, paying: 0 };
  const g = grow(still, ctx, dateOfBirth, sixtyOn).lisa;
  const today = outcome('other', ctx.on, ctx.on >= rules.penaltyFreeFrom! ? 0 : lisaWithdrawalChargeOn(ctx.on), grow(still, ctx, dateOfBirth, ctx.on));
  const growth = today.value > 0 ? g / today.value : 1;

  // A point a year (a quarter over a short time), to 60 or the day you buy, whichever is later.
  const end = maxDate(sixtyOn, buyOn)!;
  const span = Math.max(1, Math.ceil(diffDays(ctx.on, end) / 365.25));
  const step = span > 6 ? 12 : 3;
  const count = Math.max(1, Math.ceil(diffDays(ctx.on, end) / (MONTH_DAYS * step)));
  const points = Array.from({ length: count + 1 }, (_, n) => {
    const day = n === count ? end : addDays(ctx.on, Math.round(n * step * MONTH_DAYS));
    const v = grow(i, ctx, dateOfBirth, day);
    const past = day >= rules.penaltyFreeFrom!;
    const net = (rate: number) => fromMinor(toMinor(v.lisa) - share(toMinor(v.lisa), past ? 0 : rate));
    return { date: day, value: net(0), overCap: net(lisaWithdrawalChargeOn(day, true)), other: net(lisaWithdrawalChargeOn(day)), isa: fromMinor(toMinor(v.isa)) };
  }).filter((x, n, all) => n === 0 || x.date > all[n - 1]!.date);

  return {
    cap,
    lowerChargeFrom,
    overCapBefore: before,
    overCapAfter: after,
    outcomes,
    applies,
    capCost: overCap.charge,
    breakEvenPrice: fromMinor(toMinor(cap) + toMinor(overCap.charge)),
    todayPriceAtCap: cap / Math.pow(1 + i.priceGrowth, years),
    sixtyOn,
    yearsToSixty,
    sixtyToday: g / deflator,
    outNowToday: (today.net * growth) / deflator,
    paymentsEnd: rules.contributionsEnd!,
    points,
  };
}
