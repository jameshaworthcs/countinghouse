// Investments, ISAs and pensions: value, contributions, growth, money-weighted return, holdings,
// charges and their drag, LISA specifics, and the retirement outlook with a range. Parameters come
// from params.ts; equations are in docs/FORMULAS.md §7–§9.

import { ACCOUNT_TYPE_META, balanceModeOf } from '../../shared/accounts';
import type { InvestmentAccountSummary, InvestmentsResponse } from '../../shared/api';
import { diffDays, formatDate, minDate, today, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, roundMoney, subMoney, toMinor } from '../../shared/money';
import { applyShareMinor, isJoint, shareOf } from '../../shared/ownership';
import type { Account, HmrcRecord, HoldingsSnapshot } from '../../shared/schema';
import { ageOn, birthdayAt, lisaPenaltyAdjustedValue, pensionAccessDate, statePensionDate, statePensionFullYearly, taxYearOf, taxYearParams } from '../../shared/uk';
import { liveFor, type LiveOverrides } from '../feeds/live';
import type { Store } from '../store';
import { attributeGain, sumAtRates, type AtRate } from './attribution';
import { providerPaidIn, yearlyIncomes, type BalanceEngine } from './balances';
import { computeBaseline, standardPeriods } from './baseline';
import { Coverage } from './coverage';
import { fxBookOf } from './fx';
import { feeDrag, retirement as retirementModel, type RetirementInput } from './model';
import { accountParams, makeResolver, poolStats } from './params';
import { assumptionsInUse, summariseParams } from './projections';

/**
 * What went into a market account (docs/FORMULAS.md §12, "Paid in"): the newest total a document
 * states, the latest valuation's or a provider's summary as new as it; else its flows, when they go
 * back to the start; else not known. In the account's own currency.
 */
export function paidIn(store: Store, engine: BalanceEngine, a: Account): { amount: number; source: 'provider' | 'transactions'; asOf?: string } | null {
  const lastSnap = store.balances(a.id).findLast((b) => !b.approximate || b.contributions !== undefined);
  const summary = providerPaidIn(store.figures, a.id)
    .filter((p) => !lastSnap || p.date >= lastSnap.date)
    .at(-1);
  if (summary) return { amount: fromMinor(summary.minor), source: 'provider', asOf: summary.date };
  if (lastSnap?.contributions !== undefined) return { amount: lastSnap.contributions, source: 'provider', asOf: lastSnap.date };
  const flows = engine.flowsOf(a.id);
  if (flows.length && engine.fromStart(a.id)) return { amount: fromMinor(flows.reduce((s, f) => s + toMinor(f.amount), 0)), source: 'transactions' };
  return null;
}

/** Money-weighted annual return. Flows: negative = money you put in, positive = value out. */
export function xirr(flows: { date: string; amount: number }[]): number | null {
  if (flows.length < 2) return null;
  const t0 = flows[0]!.date;
  const years = flows.map((f) => diffDays(t0, f.date) / 365.25);
  if (years[years.length - 1]! < 0.08) return null;
  const npv = (r: number) => flows.reduce((s, f, i) => s + f.amount / Math.pow(1 + r, years[i]!), 0);
  const dnpv = (r: number) => flows.reduce((s, f, i) => s - (years[i]! * f.amount) / Math.pow(1 + r, years[i]! + 1), 0);
  let r = 0.05;
  for (let i = 0; i < 50; i++) {
    const v = npv(r);
    const d = dnpv(r);
    if (!Number.isFinite(v) || !Number.isFinite(d) || d === 0) break;
    const next = r - v / d;
    if (!Number.isFinite(next) || next <= -0.99) break;
    if (Math.abs(next - r) < 1e-7) return next;
    r = next;
  }
  // Bisection fallback.
  let lo = -0.99;
  let hi = 5;
  if (npv(lo) * npv(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

function isInvestmentAccount(a: Account): boolean {
  const meta = ACCOUNT_TYPE_META[a.type];
  if (a.type === 'property' || a.type === 'other_asset' || a.type === 'state_pension' || a.type === 'db_pension' || a.type === 'cash_isa') return false;
  return balanceModeOf(a) === 'market' || Boolean(meta.isa) || Boolean(meta.pension);
}

/** Your share of a joint account's holdings: the units, values, costs and gains; prices are what they are. The snapshot itself when it is all yours. */
function myHoldings(snapshot: HoldingsSnapshot, account: Account): HoldingsSnapshot {
  if (!isJoint(account)) return snapshot;
  const mine = (v: number) => fromMinor(applyShareMinor(toMinor(v), account));
  return {
    ...snapshot,
    holdings: snapshot.holdings.map((h) => ({
      ...h,
      value: mine(h.value),
      ...(h.units !== undefined ? { units: h.units * shareOf(account) } : {}),
      ...(h.costBasis !== undefined ? { costBasis: mine(h.costBasis) } : {}),
      ...(h.gain !== undefined ? { gain: mine(h.gain) } : {}),
      ...(h.fxImpact !== undefined ? { fxImpact: mine(h.fxImpact) } : {}),
    })),
    ...(snapshot.cash !== undefined ? { cash: mine(snapshot.cash) } : {}),
    totalValue: mine(snapshot.totalValue),
  };
}

/** Investments today. `live` is an account's value from a live reading that stands for today (feeds/live.ts). */
export function investments(store: Store, engine: BalanceEngine, live?: LiveOverrides): InvestmentsResponse {
  const now = today();
  const dob = store.profile.dateOfBirth;
  const resolver = makeResolver(store, now);
  const { set } = resolver;
  const rates = fxBookOf(store);
  const coverage = new Coverage(store);
  const inflation = set.resolve('inflation').value;
  // Contributions going forward: the last 12 months where covered, else the last 3.
  const [recentPeriod, yearPeriod] = standardPeriods(now, coverage);
  const yearBaseline = computeBaseline(store, coverage, yearPeriod!.from, yearPeriod!.to, set);
  const baseline = yearBaseline.available ? yearBaseline : computeBaseline(store, coverage, recentPeriod!.from, recentPeriod!.to, set);
  const flowFor = new Map(baseline.wrappers.map((w) => [w.accountId, w]));
  const retirementDate = dob ? birthdayAt(dob, store.profile.retirementAge) : null;
  const horizonMonths = retirementDate && retirementDate > now ? Math.round(diffDays(now, retirementDate) / 30.4375) : 120;

  const accounts: InvestmentAccountSummary[] = [];
  const allocation = new Map<string, number>();
  let totalValue = 0;
  // Paid in and growth only over accounts where both the value and what went in are known: an
  // account whose contributions are not known yet would otherwise count its whole value as growth.
  let knownContrib = 0;
  let knownInvested = 0;
  let knownGrowth = 0;
  let known = 0;
  let paidInUnknown = 0;
  let pensions = 0;
  let isas = 0;
  let annualCharges = 0;
  const pensionParams = [];
  /** Each pension as the outlook follows it: by itself, so that a fee one pays takes nothing from the others. */
  const pensionPaths: RetirementInput['accounts'] = [];

  for (const a of store.accounts.filter((x) => x.status === 'open' && isInvestmentAccount(x))) {
    const meta = ACCOUNT_TYPE_META[a.type];
    const latest = engine.latest(a.id, now);
    const mine = liveFor(live, a.id);
    // Approximate figures stand in for the value only: they are not history, and they give the
    // total paid in only when you entered one with them.
    const all = store.balances(a.id);
    const snaps = all.filter((b) => !b.approximate);
    const lastSnap = all.findLast((b) => !b.approximate || b.contributions !== undefined);
    // External flows, each dated from when the value holds it (balances.ts, insideValuations).
    const flowsTx = engine.flowsOf(a.id);
    const fromStart = engine.fromStart(a.id);
    // A live reading's paid in, from the provider's cash movements, is the newest the provider says.
    const paid = mine?.contributions !== undefined ? { amount: mine.contributions, source: 'provider' as const, asOf: now } : paidIn(store, engine, a);
    // Worked out in the account's own currency: its value, what went in and each flow are all in it. Then
    // in pounds, each at the rate for its own day, so an account in dollars never sets pounds against
    // dollars, and its growth holds what exchange rates made (docs/FORMULAS.md §12). Your share of it all
    // on a joint account. A currency has a rate on every day or on none (`FxBook`).
    const convertible = rates.has(a.currency);
    const at = (own: number, day: ISODate): AtRate & { dated: boolean } => {
      const r = rates.rateOn(a.currency, day)!;
      return { minor: toMinor(own), rate: r.rate, dated: r.source === 'dated' };
    };
    const mineOf = (minor: number) => fromMinor(applyShareMinor(minor, a));
    const pounds = (own: number | null, day: ISODate = now) => (own === null || !convertible ? null : mineOf(sumAtRates([at(own, day)])));
    // The account's start, as far as the data goes: the first payment in when they go back to it, else its first data.
    const openedAt = (fromStart ? flowsTx[0]?.date : undefined) ?? minDate(engine.firstDataDate(a.id), flowsTx[0]?.date, now)!;
    // A total paid in, as payments at their own days' rates: those in the data, and what the total has beyond them at the start's.
    const paidAt = (own: number, upTo: ISODate) => {
      const flows = a.currency === 'GBP' ? [] : flowsTx.filter((f) => f.date <= upTo).map((f) => at(f.amount, f.date));
      return [at(fromMinor(toMinor(own) - flows.reduce((s, f) => s + f.minor, 0)), openedAt), ...flows].filter((x) => x.minor !== 0);
    };
    const paidPounds = (own: number | null, upTo: ISODate) => (own === null || !convertible ? null : mineOf(sumAtRates(paidAt(own, upTo))));
    const paidTo = paid?.asOf ?? now;
    const contributions = paidPounds(paid?.amount ?? null, paidTo);
    const contributionsSource: InvestmentAccountSummary['contributionsSource'] = contributions === null ? null : (paid?.source ?? null);
    const ownValue = mine ? mine.value : (latest?.value ?? null);
    const value = pounds(ownValue);
    // LISA providers usually report your contributions and the government bonus separately; the
    // bonus is not investment growth.
    const bonusSeparate = a.type === 'lisa' && contributionsSource === 'provider' && lastSnap?.bonusToDate !== undefined ? lastSnap.bonusToDate : 0;
    const ownInvested = paid ? roundMoney(paid.amount + bonusSeparate) : null;
    const invested = paidPounds(ownInvested, paidTo);
    // The pounds shown always add up: growth is the value less what went in, each at its own day's rate.
    const growth = value !== null && invested !== null ? subMoney(value, invested) : null;
    // Money-weighted return over the period with valuations: the first recorded value as if
    // invested then, later external flows, and the last value known: a live reading's today, else the
    // last valuation's on its own day, as the time since says nothing of what it made. An account that
    // moves with its rows is known to its last one. Each is what the engine says it was worth that
    // day, with the cash a valuation of its investments alone leaves out.
    const firstSnap = snaps[0];
    const worthOn = (day: ISODate) => engine.balanceOn(a.id, day)?.value ?? 0;
    const knownTo = balanceModeOf(a) === 'ledger' ? minDate(engine.lastDataDate(a.id), now) : snaps.findLast((b) => b.date <= now)?.date;
    const end = mine ? { date: now, amount: mine.value } : firstSnap && knownTo && knownTo > firstSnap.date ? { date: knownTo, amount: worthOn(knownTo) } : null;
    const started = firstSnap ? worthOn(firstSnap.date) : 0;
    const cashFlows = firstSnap && end ? [{ date: firstSnap.date, amount: -started }, ...flowsTx.filter((t) => t.date > firstSnap.date && t.date <= end.date).map((t) => ({ date: t.date, amount: -t.amount }))] : [];
    // With published rates, in pounds as the growth is: what exchange rates did is part of the return. At
    // one rate it is the same either way, so the account's own currency gives it unrounded.
    const inPounds = convertible && rates.span(a.currency) !== undefined;
    const returnFlows = inPounds ? [...cashFlows, ...(end ? [end] : [])].map((f) => ({ date: f.date, amount: sumAtRates([at(f.amount, f.date)]) / 100 })) : [...cashFlows, ...(end ? [end] : [])];
    const irr = end && started > 0 ? xirr(returnFlows) : null;
    // The growth shown, split between the investment and exchange rates; with what went in not known, the
    // gain since its first valuation.
    let attribution: InvestmentAccountSummary['attribution'];
    const from = ownInvested !== null ? openedAt : firstSnap?.date;
    if (convertible && a.currency !== 'GBP' && ownValue !== null && from && (ownInvested !== null || from < now)) {
      const opening = at(ownInvested !== null ? 0 : firstSnap!.balance, from);
      const closing = at(ownValue, now);
      const flows = ownInvested !== null ? paidAt(ownInvested, paidTo) : flowsTx.filter((f) => f.date > from).map((f) => at(f.amount, f.date));
      const split = attributeGain(opening, closing, flows);
      // Your share, adding up to the growth shown to the penny.
      const total = growth !== null ? toMinor(growth) : applyShareMinor(split.total, a);
      const underlying = split.currency === 0 ? total : applyShareMinor(split.underlying, a);
      attribution = {
        underlying: fromMinor(underlying),
        currency: fromMinor(total - underlying),
        total: fromMinor(total),
        openingRate: opening.rate,
        closingRate: closing.rate,
        rateSource: [opening, closing, ...flows].every((x) => x.dated) ? 'dated' : 'fallback',
        from,
        to: now,
      };
    }

    let cumulative = 0;
    const flowIdx = [...flowsTx];
    const history = snaps.flatMap((s) => {
      while (flowIdx.length && flowIdx[0]!.date <= s.date) cumulative += toMinor(flowIdx.shift()!.amount);
      const worth = pounds(s.balance, s.date);
      return worth === null ? [] : [{ date: s.date, value: worth, contributions: paidPounds(s.contributions ?? (fromStart ? fromMinor(cumulative) : null), s.date) }];
    });
    const holdingsList = store.holdings(a.id);
    const latestHoldings = holdingsList[holdingsList.length - 1];
    const holdings = latestHoldings ? myHoldings(latestHoldings, a) : null;

    const params = accountParams(store, engine, resolver, a, now);
    // Accounts whose holdings are not known show as such, not as the "mixed" they are modelled as.
    if (params.value > 0 && a.includeInNetWorth) {
      if (!params.holdingsKnown) allocation.set('unknown', (allocation.get('unknown') ?? 0) + params.value);
      else for (const [cls, share] of Object.entries(params.exposure)) if (share > 0) allocation.set(cls, (allocation.get(cls) ?? 0) + share * params.value);
    }
    const flows = flowFor.get(a.id);
    const rate = params.fundFee.value + params.platformFee.value;
    const annual = roundMoney(params.value * rate + params.platformFixed.value);
    const drag = feeDrag({ start: params.value, monthlyContribution: (flows?.personal ?? 0) + (flows?.external ?? 0), months: horizonMonths, mu: params.expectedReturn.value, sigma: params.volatility.value, fee: rate, fixedFee: params.platformFixed.value });
    const deflator = Math.pow(1 + inflation, horizonMonths / 12);
    if (meta.pension) {
      pensionParams.push(params);
      pensionPaths.push({ start: value !== null && a.includeInNetWorth ? value : 0, monthlyContribution: (flows?.personal ?? 0) + (flows?.external ?? 0), mu: params.expectedReturn.value, sigma: params.volatility.value, fee: rate, fixedFee: params.platformFixed.value });
    }

    const summary: InvestmentAccountSummary = {
      id: a.id,
      name: a.name,
      type: a.type,
      typeLabel: meta.label,
      value,
      estimated: mine ? false : (latest?.estimated ?? false),
      ...(!mine && latest?.estimatedFrom ? { estimatedFrom: latest.estimatedFrom } : {}),
      asOf: mine ? now : engine.lastDataDate(a.id),
      contributions,
      contributionsSource,
      ...(contributions !== null && invested !== null && invested !== contributions ? { bonusAdded: subMoney(invested, contributions) } : {}),
      ...(mine ? { live: { at: mine.at, feed: mine.feed, recorded: latest?.gbp ?? null, recordedAsOf: engine.lastDataDate(a.id) } } : {}),
      growth,
      growthPct: growth !== null && ownValue !== null && ownInvested ? (inPounds ? (invested ? growth / invested : null) : subMoney(ownValue, ownInvested) / ownInvested) : null,
      xirr: irr,
      xirrTo: irr === null ? null : end!.date,
      history,
      holdings,
      params: summariseParams(params),
      charges: { annual, drag: Math.round(drag.drag / deflator), horizonYears: Math.round((horizonMonths / 12) * 10) / 10, rate },
      ...(attribution ? { attribution } : {}),
      ...(isJoint(a) ? { ownershipShare: shareOf(a) } : {}),
    };
    if (a.type === 'lisa') {
      const bonusTx = store.transactions(a.id).filter((t) => t.category === 'government-bonus');
      const penaltyFreeFrom = dob ? birthdayAt(dob, 60) : null;
      const free = penaltyFreeFrom !== null && penaltyFreeFrom <= now;
      summary.lisa = {
        bonusToDate: pounds(lastSnap?.bonusToDate ?? (bonusTx.length ? fromMinor(bonusTx.reduce((s, t) => s + toMinor(t.amount), 0)) : null)),
        penaltyAdjustedValue: value === null || free ? value : lisaPenaltyAdjustedValue(value, taxYearOf(now)),
        penaltyFreeFrom,
      };
    }
    if (meta.pension) summary.pension = { accessDate: dob ? pensionAccessDate(dob, now) : null };
    accounts.push(summary);
    if (value !== null && a.includeInNetWorth) {
      totalValue += toMinor(value);
      annualCharges += toMinor(annual);
      if (meta.pension) pensions += toMinor(value);
      if (meta.isa) isas += toMinor(value);
    }
    if (value !== null && a.includeInNetWorth) {
      if (growth !== null && contributions !== null && invested !== null) {
        known++;
        knownContrib += toMinor(contributions);
        knownInvested += toMinor(invested);
        knownGrowth += toMinor(growth);
      } else paidInUnknown++;
    }
  }

  // Retirement outlook.
  const withdrawal = assumptionsInUse(set, ['withdrawal.rate'])[0]!;
  const pool = poolStats(pensionParams, resolver.rho);
  const monthlyPersonal = pensionParams.reduce((s, p) => s + (flowFor.get(p.accountId)?.personal ?? 0), 0);
  const monthlyExternal = pensionParams.reduce((s, p) => s + (flowFor.get(p.accountId)?.external ?? 0), 0);
  const notes: string[] = [];
  let pot = null;
  let income = null;
  if (dob && retirementDate) {
    const monthsToRetirement = Math.max(0, Math.round(diffDays(now, retirementDate) / 30.4375));
    const result = retirementModel({
      months: monthsToRetirement,
      accounts: pensionPaths,
      contributionGrowth: set.resolve('contribution.growth').value,
      pool,
      inflation,
      withdrawalRate: withdrawal.value,
    });
    pot = { p10: Math.round(result.pot.p10), p50: Math.round(result.pot.p50), p90: Math.round(result.pot.p90) };
    income = { p10: Math.round(result.income.p10), p50: Math.round(result.income.p50), p90: Math.round(result.income.p90) };
    notes.push(`Pension pots grow at their own expected returns after charges, with ${fmtPct(inflation)} inflation taken off to show today's money. The range is the 10th to 90th percentile.`);
    notes.push(
      baseline.available
        ? `Contributions carry on at ${formatMoney(Math.round(monthlyPersonal + monthlyExternal), { decimals: 0 })} a month (from ${baseline.basis.kind === 'months' ? `${baseline.basis.months.length} complete month${baseline.basis.months.length > 1 ? 's' : ''}` : `${baseline.basis.days} days`} of data), rising with the contribution-growth assumption, until you retire.`
        : 'Contributions are not known yet (they need a month of data for every account), so the pots grow from today’s values with nothing more paid in: a floor, not a forecast.',
    );
    notes.push(`Income is the pots × a ${fmtPct(withdrawal.value)} sustainable withdrawal rate (${withdrawal.source === 'fallback' ? 'fallback' : withdrawal.source === 'owner' ? 'your figure' : 'researched'}), rising with inflation.`);
    if (ageOn(dob, now) >= store.profile.retirementAge) notes.push('You are at or past your retirement age in Settings; the figures are for today.');
  } else notes.push('Add your date of birth in Settings to see a retirement outlook.');

  // State Pension: the latest forecast, HMRC's (your gov.uk forecast, as imported) or one you recorded
  // (a forecast figure on the account, or a balance that carries the income), else the full new State
  // Pension (fallback). Of one day, what you typed comes first, then HMRC's. It starts when HMRC last
  // said, as only its forecasts say when: a newer income changes the amount alone. Else the timetable's.
  const forecasts = [
    ...store.accounts
      .filter((a) => a.type === 'state_pension')
      .flatMap((a) => yearlyIncomes(store, a.id).map((y) => ({ ...y, payableFrom: undefined, hmrc: undefined }))),
    ...store.hmrc.flatMap((r) => (r.type === 'state-pension-forecast' ? [{ date: r.asOf, annualIncome: r.annual, typed: false, payableFrom: r.payableFrom, hmrc: r }] : [])),
  ].sort((a, b) => a.date.localeCompare(b.date) || Number(a.typed) - Number(b.typed));
  const forecast = forecasts.at(-1);
  const spDate = forecasts.filter((f) => f.payableFrom).at(-1)?.payableFrom ?? (dob ? statePensionDate(dob) : null);
  const h = forecast?.hmrc;
  const statePension = forecast
    ? {
        annual: forecast.annualIncome,
        source: 'forecast' as const,
        basis: h ? `HMRC’s forecast of ${formatDate(forecast.date)} (in today's money)` : `Your forecast recorded on ${forecast.date} (in today's money)`,
        startsOn: spDate,
        ...(h
          ? {
              hmrc: {
                asOf: h.asOf,
                weekly: h.weekly,
                annual: h.annual,
                ...(h.monthly !== undefined ? { monthly: h.monthly } : {}),
                ...(h.payableFrom ? { payableFrom: h.payableFrom } : {}),
                ...(h.recordTo ? { recordTo: h.recordTo } : {}),
                ...(h.qualifyingYears !== undefined ? { qualifyingYears: h.qualifyingYears } : {}),
                ...(h.yearsNeeded !== undefined ? { yearsNeeded: h.yearsNeeded } : {}),
                ...(h.assumesYears !== undefined ? { assumesYears: h.assumesYears } : {}),
                ...(h.maximum !== undefined ? { maximum: h.maximum } : {}),
              },
            }
          : {}),
      }
    : dob
      ? { annual: statePensionFullYearly(taxYearOf(now)), source: 'fallback' as const, basis: `Fallback: the full new State Pension for ${taxYearOf(now).label}. Your gov.uk forecast replaces it (it depends on your National Insurance record).`, startsOn: spDate }
      : null;
  if (statePension && retirementDate && spDate && spDate > retirementDate) {
    const gap = Math.round((diffDays(retirementDate, spDate) / 365.25) * 10) / 10;
    notes.push(`The State Pension starts on ${formatDate(spDate)}, ${gap} year${gap === 1 ? '' : 's'} after you plan to retire.`);
  }
  const dbPensions = store.accounts
    .filter((a) => a.type === 'db_pension' && a.status === 'open')
    .map((a) => ({ accountId: a.id, name: a.name, annual: yearlyIncomes(store, a.id).at(-1)?.annualIncome ?? 0, payableAge: a.pension?.payableAge ?? null, revaluation: a.pension?.revaluation ?? null, increases: a.pension?.increases ?? null }))
    .filter((p) => p.annual > 0);
  const dbIncome = fromMinor(dbPensions.reduce((s, p) => s + toMinor(p.annual), 0));
  const ty = taxYearParams(taxYearOf(now));

  const allocTotal = [...allocation.values()].reduce((s, v) => s + v, 0);
  return {
    totals: {
      value: fromMinor(totalValue),
      contributions: known ? fromMinor(knownContrib) : null,
      ...(knownInvested !== knownContrib ? { bonusAdded: fromMinor(knownInvested - knownContrib) } : {}),
      growth: known ? fromMinor(knownGrowth) : null,
      growthPct: known && knownInvested ? knownGrowth / knownInvested : null,
      paidInUnknown,
      pensions: fromMinor(pensions),
      isas: fromMinor(isas),
      annualCharges: fromMinor(annualCharges),
    },
    accounts,
    allocation: [...allocation.entries()].map(([assetClass, v]) => ({ assetClass, value: Math.round(v * 100) / 100, share: allocTotal ? v / allocTotal : 0 })).sort((a, b) => b.value - a.value),
    retirement: {
      age: store.profile.retirementAge,
      date: retirementDate,
      potToday: fromMinor(pensions),
      monthlyPersonal: Math.round(monthlyPersonal * 100) / 100,
      monthlyExternal: Math.round(monthlyExternal * 100) / 100,
      contributionsKnown: baseline.available,
      pot,
      income,
      withdrawalRate: withdrawal,
      statePension,
      niRecord: niRecord(store),
      dbIncome,
      dbPensions,
      taxFreeCash: { share: ty.pensionTaxFreeShare, lumpSumAllowance: ty.lumpSumAllowance },
      pool: { mu: pool.mu, sigma: pool.sigma, fee: pool.fee },
      assumptions: assumptionsInUse(set, ['inflation', 'contribution.growth', 'withdrawal.rate']),
      notes,
    },
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toLocaleString('en-GB', { maximumFractionDigits: 2 })}%`;
}

/** Your National Insurance record: each tax year as HMRC's page last showed it, newest first. */
function niRecord(store: Store): InvestmentsResponse['retirement']['niRecord'] {
  const latest = new Map<string, Extract<HmrcRecord, { type: 'ni-year' }>>();
  for (const r of store.hmrc) if (r.type === 'ni-year' && (!latest.has(r.taxYear) || latest.get(r.taxYear)!.asOf < r.asOf)) latest.set(r.taxYear, r);
  return [...latest.values()]
    .sort((a, b) => b.taxYear.localeCompare(a.taxYear))
    .map((r) => ({
      taxYear: r.taxYear,
      status: r.status,
      contributions: r.contributions.map((c) => ({ kind: c.kind, ...(c.amount !== undefined ? { amount: c.amount } : {}) })),
      ...(r.voluntaryCost !== undefined ? { voluntaryCost: r.voluntaryCost } : {}),
      ...(r.payBy ? { payBy: r.payBy } : {}),
      ...(r.text ? { text: r.text } : {}),
      asOf: r.asOf,
    }));
}
