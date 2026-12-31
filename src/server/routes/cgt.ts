// Capital Gains Tax (docs/FORMULAS.md §24): a tax year's working, and the records of yours it needs that no
// trade gives (cgt.json). Changing those is the owner's alone: no token may (tokens.ts lists neither route).

import { Hono } from 'hono';
import type { CgtAdjustmentsResponse } from '../../shared/api';
import { isSmallCash } from '../../shared/cgt';
import { formatDate, today, type ISODate } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import { CgtAdjustmentInputSchema, CgtAdjustmentSchema, type CgtAdjustmentInput } from '../../shared/schema';
import { isCgtAccount } from '../../shared/trades';
import { parseTaxYear, TAX_YEAR_PARAMS, taxYearOf, taxYearParams, type TaxYear } from '../../shared/uk';
import { cgtHoldings, cgtShare, cgtView, type CgtIncome } from '../analytics/cgt';
import { agentTokenOf as tokenOf, byField, readJson, type AppContext } from '../context';
import { nowISO, randomHex } from '../fsutil';
import { StoreError, type Store } from '../store';

const KIND_WORDS: Record<CgtAdjustmentInput['kind'], string> = {
  opening_pool: 'an opening holding',
  stock_split: 'a split',
  notional_distribution: 'a notional distribution',
  excess_reportable_income: 'excess reportable income',
  manual_disposal: 'a sale',
  account_transfer: 'a move between accounts',
  confirmed_holding: 'a holding you confirmed',
  prior_loss: 'an earlier year’s loss',
  return_of_capital: 'capital paid back',
  equalisation: 'an equalisation payment',
  share_exchange: 'a takeover',
  demerger: 'a demerger',
  spouse_transfer_in: 'a transfer from a spouse or civil partner',
  spouse_transfer_out: 'a transfer to a spouse or civil partner',
};

const DAY_WORDS = 'The day: give one there is, such as 6 April 2025.';
/** What to put right in a record, by its fields: in the words its form has for them, never a field's own name. */
const recordWords = byField(
  {
    kind: 'What it is: choose one of the kinds of record.',
    instrumentKey: 'The share or fund: give its ISIN, its ticker or its whole name.',
    isin: 'The ISIN: 2 letters, then 9 letters or numbers, then a last number.',
    name: 'The name of the share: give it in no more than 300 characters.',
    asOf: DAY_WORDS,
    date: DAY_WORDS,
    units: 'The units: give a number more than 0 (or 0 for a holding of none).',
    ratioTo: 'The new shares: give a number more than 0.',
    ratioFrom: 'The old shares: give a number more than 0.',
    allowableCostGbp: 'What they cost: give pounds and pence, such as 913.40, and no more than 2 decimal places.',
    proceedsGbp: 'What it raised: give pounds and pence, such as 913.40, and no more than 2 decimal places.',
    feesGbp: 'The costs of selling: give pounds and pence, such as 11.95, and no more than 2 decimal places.',
    newInstrumentKey: 'The new share: give its ISIN, its ticker or its whole name.',
    newIsin: 'The new share’s ISIN: 2 letters, then 9 letters or numbers, then a last number.',
    newName: 'The name of the new share: give it in no more than 300 characters.',
    newValueGbp: 'What the new shares were worth: give pounds and pence, such as 913.40, more than 0 and with no more than 2 decimal places.',
    keptValueGbp: 'What the old shares were worth: give pounds and pence, such as 913.40, more than 0 and with no more than 2 decimal places.',
    valueAfterGbp: 'What the holding was worth after it: give pounds and pence, such as 913.40, and no more than 2 decimal places.',
    cashGbp: 'The money that came with them: give pounds and pence, such as 913.40, more than 0 and with no more than 2 decimal places.',
    amountGbp: 'The amount: give pounds and pence, such as 913.40, more than 0 and with no more than 2 decimal places.',
    taxYear: 'The tax year: give one such as 2024/25.',
    accountId: 'The account: choose one of yours.',
    fromAccountId: 'The account they left: choose one of yours.',
    toAccountId: 'The account they came to: choose one of yours.',
    note: 'The note: no more than 500 characters.',
    whole: 'Whether it is all you held: yes or no.',
  },
  'Nothing in this record can be read. Fill it in again.',
);

/** The day a record is of. */
const dayOf = (a: CgtAdjustmentInput): ISODate | undefined => (a.kind === 'prior_loss' ? undefined : a.kind === 'opening_pool' ? a.asOf : a.date);

/** Why a record names an account it cannot: only a taxable one has shares in the pools. */
function accountProblem(store: Store, id: string, moved: boolean): string | undefined {
  const account = store.account(id);
  if (!account) return 'That account is no longer here: choose another.';
  if (isCgtAccount(account)) return undefined;
  return `${account.name} is not a taxable account that holds shares.${moved ? ' Shares put into an ISA, a pension or a company are sold first, for tax: add the sale.' : ''}`;
}

/** Why a record cannot be kept, beyond its shape. */
function problemOf(store: Store, a: CgtAdjustmentInput, current: readonly CgtAdjustmentInput[], now: ISODate): string | undefined {
  const date = dayOf(a);
  if (date && date > now) return `${formatDate(date, { year: true })} is in the future.`;
  if (a.kind === 'stock_split' && a.ratioFrom === a.ratioTo) return 'A split gives a different number of shares from the ones before it.';
  // Over what is always small (CG57835), what goes with the money rests on what the rest is worth.
  if (a.kind === 'return_of_capital' && a.valueAfterGbp === undefined && !isSmallCash(toMinor(a.amountGbp), undefined)) return 'It is over £3,000, so give what the holding was worth just after it: the cost that goes with it rests on that.';
  if (a.kind === 'share_exchange' && a.cashGbp !== undefined && a.newValueGbp === undefined) return 'Money came with the new shares, so give what those were worth that day: the cost is shared between the two by it.';
  if ((a.kind === 'share_exchange' || a.kind === 'demerger') && a.newInstrumentKey === a.instrumentKey) return 'The new share is the one it came from: choose another.';
  if (a.kind === 'share_exchange' && current.some((x) => x.kind === 'share_exchange' && x.instrumentKey === a.instrumentKey && x.date === a.date)) return 'You gave a takeover of that share on that day already, and it takes all of them. For a second kind of share that came too, add it as a demerger of the first.';
  if (a.kind === 'manual_disposal' && (a.feesGbp ?? 0) > a.proceedsGbp) return 'The costs of selling are more than it raised.';
  if (a.kind === 'account_transfer') {
    const ids = [a.fromAccountId, a.toAccountId].filter((id) => id !== undefined);
    if (!ids.length) return 'Say which account the shares left, or came to.';
    if (a.fromAccountId === a.toAccountId) return 'The shares left one account and came to another.';
    return ids.map((id) => accountProblem(store, id, true)).find((p) => p !== undefined);
  }
  if (a.kind === 'confirmed_holding') {
    if (current.some((x) => x.kind === 'confirmed_holding' && x.accountId === a.accountId && x.date === a.date && x.instrumentKey === a.instrumentKey)) return 'You confirmed what that account held of it that day already: take that away first.';
    return accountProblem(store, a.accountId, false);
  }
  if (a.kind === 'prior_loss') {
    if (parseTaxYear(a.taxYear)!.startYear > taxYearOf(now).startYear) return `${a.taxYear} has not begun.`;
    if (current.some((x) => x.kind === 'prior_loss' && x.taxYear === a.taxYear)) return `There is a loss for ${a.taxYear} already: take it away first, and give the year’s whole loss.`;
  }
  return undefined;
}

export function cgtRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const { store } = ctx;
  const ownerOnly = (c: Parameters<typeof tokenOf>[0]) => {
    if (tokenOf(c)) throw new StoreError('Only the owner changes these records.', 403);
  };

  /** What your income leaves of the basic rate band: from the return of a year that has ended, else the band's own estimate. */
  const incomeOf = (ty: TaxYear): CgtIncome => {
    const r = ty.end < today() ? ctx.analytics.selfAssessment(ty.label).taxReturn : null;
    if (r) return { basicBandLeft: fromMinor(Math.max(0, toMinor(r.calculation.basicRateLimit) - toMinor(r.calculation.taxableIncome))), basis: 'return' };
    const band = ctx.analytics.allowances(ty.label).taxBand;
    const limit = band.lines.reduce((s, l) => (l.kind === 'extension' ? s + toMinor(l.amount) : s), toMinor(taxYearParams(ty).basicRateLimit));
    return { basicBandLeft: fromMinor(Math.max(0, limit - toMinor(band.taxable))), basis: band.basis };
  };

  /** The share a takeover or a demerger gave, under the key it goes by here. It may be one nothing here has yet: this is how it came. */
  const withNewShare = (a: CgtAdjustmentInput): CgtAdjustmentInput => {
    if (a.kind !== 'share_exchange' && a.kind !== 'demerger') return a;
    const share = cgtShare(store, { instrumentKey: a.newInstrumentKey, isin: a.newIsin, name: a.newName });
    if (share.problem) throw new StoreError(`${share.problem} Give the new share’s ISIN.`, 422);
    if (!share.known && !share.isin) return a;
    return { ...a, newInstrumentKey: share.key, ...(share.isin ? { newIsin: share.isin } : {}), newName: a.newName ?? share.name };
  };

  /**
   * A record under the key its share goes by here, whichever way it was named. One of no share here is refused,
   * but for a holding from before, a sale or a transfer from your partner, which may be all there is of it: it would change nothing, unseen.
   */
  const named = (a: CgtAdjustmentInput): CgtAdjustmentInput => {
    if (a.kind === 'prior_loss') return a;
    const share = cgtShare(store, a);
    const whole = { ...withNewShare(a), instrumentKey: share.key, ...(share.isin ? { isin: share.isin } : {}), name: a.name ?? share.name };
    if (share.known) return whole;
    if (share.problem) throw new StoreError(`${share.problem} Give its ISIN.`, 422);
    // One of the instruments you keep is named in full, though nothing here holds it.
    if (a.kind === 'opening_pool' || a.kind === 'manual_disposal' || a.kind === 'spouse_transfer_in') return share.isin ? whole : a;
    throw new StoreError(`No share in your trades or holdings goes by “${a.instrumentKey}”. Choose it from the list, or give its ISIN, its ticker or its whole name.`, 422);
  };

  app.get('/adjustments', (c) => c.json({ adjustments: store.cgtAdjustments, holdings: cgtHoldings(store) } satisfies CgtAdjustmentsResponse));

  app.post('/adjustments', async (c) => {
    ownerOnly(c);
    const given = await readJson(c, CgtAdjustmentInputSchema, recordWords);
    const input = named(given);
    const stamp = nowISO();
    const record = CgtAdjustmentSchema.parse({ id: `cga_${randomHex(6)}`, ...input, createdAt: stamp, updatedAt: stamp });
    await store.updateCgtAdjustments((current) => {
      const problem = problemOf(store, input, current, today());
      if (problem) throw new StoreError(problem, 422);
      return [...current, record];
    }, `capital gains: add ${KIND_WORDS[input.kind]}`);
    return c.json(record, 201);
  });

  app.delete('/adjustments/:id', async (c) => {
    ownerOnly(c);
    const id = c.req.param('id');
    const record = store.cgtAdjustments.find((a) => a.id === id);
    if (!record) throw new StoreError('That record is no longer there.', 404);
    await store.updateCgtAdjustments((current) => current.filter((a) => a.id !== id), `capital gains: take away ${KIND_WORDS[record.kind]}`);
    return c.json({ ok: true });
  });

  /** A tax year as "2025-26" (or its first year, "2025"). */
  app.get('/:taxYear', (c) => {
    const ty = parseTaxYear(c.req.param('taxYear'));
    const [first, current] = [TAX_YEAR_PARAMS[0]!.from, taxYearOf(today())];
    if (!ty || ty.startYear < first || ty.startYear > current.startYear) throw new StoreError(`A tax year from ${first}-${String(first + 1).slice(2)} to ${current.label.replace('/', '-')}.`, 400);
    return c.json(cgtView(store, ty, incomeOf(ty)));
  });

  return app;
}
