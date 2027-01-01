// The records of yours the Capital Gains working needs and no trade gives (cgt.json, docs/DATA_FORMAT.md): what each
// kind is called, the form it is typed into, and that form as the API takes it. Pure, so tests read it.

import { ACCOUNT_TYPE_META, balanceModeOf } from '../../../shared/accounts';
import type { CgtAdjustmentsResponse } from '../../../shared/api';
import { today } from '../../../shared/dates';
import { isMoney } from '../../../shared/money';
import type { Account, CgtAdjustment, CgtAdjustmentInput } from '../../../shared/schema';

export type CgtKind = CgtAdjustmentInput['kind'];

export const KINDS: Record<CgtKind, { label: string; what: string }> = {
  opening_pool: { label: 'Opening holding', what: 'Shares you held before your records start, with what they cost you.' },
  account_transfer: { label: 'Move between accounts', what: 'Shares moved from one account to another. Nothing was sold, so the pool stays as it was.' },
  confirmed_holding: { label: 'Holding on a day', what: 'What an account held at the end of a day, where a screenshot or a list of holdings left some of it out.' },
  stock_split: { label: 'Stock split or consolidation', what: 'New shares in place of old. What they cost does not change.' },
  manual_disposal: { label: 'Sale not in your records', what: 'A sale, or a gift, that no statement here shows. It is matched like any other unless you give what the shares cost.' },
  prior_loss: { label: 'Loss from an earlier year', what: 'A loss you told HMRC of, as much of it as you had not used by the end of that year.' },
  notional_distribution: { label: 'Fund income kept in the fund', what: 'Income an accumulation fund kept and that was taxed as yours. It adds to what your units cost.' },
  excess_reportable_income: { label: 'Excess reportable income', what: 'An offshore reporting fund’s income over what it paid you, dated its fund distribution date. It is taxed as income, and adds to what your units cost.' },
  share_exchange: { label: 'Takeover or share exchange', what: 'All of a holding given for shares in another company. No sale: the new shares have what the old ones cost, less a part for any money that came too.' },
  demerger: { label: 'Demerger or spin-off', what: 'Shares in another company given to you beside the ones you hold. What those cost is shared between the two by what each was worth.' },
  return_of_capital: { label: 'Return of capital', what: 'Money a company paid back that is not a dividend. A small amount comes off what the shares cost; a larger one is a disposal of part of them.' },
  equalisation: { label: 'Fund equalisation', what: 'Part of the price of units you had just bought, paid back with their first distribution. It is not income, and comes off what they cost.' },
  spouse_transfer_in: { label: 'From your spouse or civil partner', what: 'Shares your partner gave you while you lived together. They cost you what they cost your partner.' },
  spouse_transfer_out: { label: 'To your spouse or civil partner', what: 'Shares you gave your partner while you lived together. They go at what they cost you: no gain and no loss.' },
};

/** The kinds as the form lists them, by what they are about. */
export const KIND_GROUPS: { label: string; kinds: CgtKind[] }[] = [
  { label: 'What you held', kinds: ['opening_pool', 'account_transfer', 'confirmed_holding'] },
  { label: 'Corporate actions', kinds: ['stock_split', 'share_exchange', 'demerger', 'return_of_capital'] },
  { label: 'Sales and losses', kinds: ['manual_disposal', 'prior_loss'] },
  { label: 'Spouse or civil partner', kinds: ['spouse_transfer_out', 'spouse_transfer_in'] },
  { label: 'Funds', kinds: ['equalisation', 'notional_distribution', 'excess_reportable_income'] },
];

/** In the share's list: one that is not on it. */
export const OTHER = '__other';

/** A share's key as you would type it: "symbol:EXA" is the working's own, and EXA is the ticker. */
export const plainKey = (key: string): string => key.replace(/^(?:sedol|symbol|name):/i, '');

/** Every field any kind has. A number not typed yet is not there: nothing is taken to be 0. */
export interface RecordForm {
  kind: CgtKind;
  /** A key from the list of holdings, OTHER, or '' for not chosen. */
  share: string;
  otherShare: string;
  /** The key a check named a share by that is not on the list: sent as it is while `otherShare` still holds it. */
  shareKey: string;
  otherName: string;
  /** The share a takeover or a demerger gave: a key from the list, OTHER, or '' for not chosen. */
  newShare: string;
  newOther: string;
  newOtherName: string;
  date: string;
  units?: number | undefined;
  cost?: number | undefined;
  proceeds?: number | undefined;
  fees?: number | undefined;
  amount?: number | undefined;
  /** Money that came with new shares, what those were worth, and what the old were worth after it. */
  cash?: number | undefined;
  newValue?: number | undefined;
  keptValue?: number | undefined;
  ratioTo?: number | undefined;
  ratioFrom?: number | undefined;
  whole: boolean;
  accountId: string;
  fromAccountId: string;
  toAccountId: string;
  taxYear: string;
  note: string;
}
/** What a button beside a problem fills in before you do. */
export type RecordDraft = Pick<RecordForm, 'kind'> & Partial<RecordForm>;
/** The same for a day's exchange rate, which is kept with the published ones and not in cgt.json. */
export type RateDraft = { kind: 'exchange_rate' } & Partial<Pick<RateForm, 'currency' | 'date'>>;
/** A year's gains and losses as totals, as they are on its return. */
export type YearGainsDraft = { kind: 'year_gains'; taxYear: string; gains?: number; losses?: number };
export type Draft = RecordDraft | RateDraft | YearGainsDraft;

/** An empty form with what is known filled in: the only account there is, when there is one. */
export function startForm(draft: RecordDraft, holdings: CgtAdjustmentsResponse['holdings'], accounts: readonly Pick<Account, 'id'>[]): RecordForm {
  const { share, ...rest } = draft;
  // A share known only by a problem's key is typed in as one of none on the list, as you would type it.
  const listed = share && holdings.some((h) => h.key === share);
  return {
    otherShare: share && !listed ? plainKey(share) : '',
    shareKey: share && !listed ? share : '',
    otherName: '',
    // Seldom one you had before.
    newShare: OTHER,
    newOther: '',
    newOtherName: '',
    date: '',
    whole: false,
    accountId: accounts.length === 1 ? accounts[0]!.id : '',
    fromAccountId: '',
    toAccountId: '',
    taxYear: '',
    note: '',
    ...rest,
    share: listed ? share : share || !holdings.length ? OTHER : '',
  };
}

export type FormErrors = Partial<Record<keyof RecordForm, string>>;

const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
/** Whether a number was typed that is more than nothing. */
const positive = (n: number | undefined): n is number => n !== undefined && n > 0;
const amount = (n: number | undefined): n is number => n !== undefined && n >= 0;
/** The most a record holds (`CgtAdjustmentInputSchema`): of units, and on either side of a split. */
const MOST = { units: 1e12, ratio: 1e6 } as const;
const NOT_YET = 'That day has not come yet.';
/** Money paid back over this is not always small, so what the rest is worth is needed (`SMALL_CASH` of shared/cgt.ts; a test holds the two together). */
export const ALWAYS_SMALL = 3_000;

/** The form as the API takes it; or what is still to put right, by field, in the form's own words. The server checks what only it knows. */
export function formInput(f: RecordForm, holdings: CgtAdjustmentsResponse['holdings'], now = today()): { input: CgtAdjustmentInput } | { errors: FormErrors } {
  const errors: FormErrors = {};
  /** The first thing wrong with a field is the one said. */
  const need = (ok: boolean, field: keyof RecordForm, text: string) => {
    if (!ok) errors[field] ??= text;
  };
  const pence = (field: 'cost' | 'proceeds' | 'fees' | 'amount' | 'cash' | 'newValue' | 'keptValue') => need(f[field] === undefined || isMoney(f[field]), field, 'Give pounds and pence, with no more than 2 decimal places.');
  const note = f.note.trim() ? { note: f.note.trim() } : {};
  if (f.kind === 'prior_loss') {
    need(Boolean(f.taxYear), 'taxYear', 'Choose the tax year.');
    need(positive(f.amount), 'amount', 'Give the loss, as a number more than 0.');
    pence('amount');
    return Object.keys(errors).length ? { errors } : { input: { kind: f.kind, taxYear: f.taxYear, amountGbp: f.amount!, ...note } };
  }

  const known = holdings.find((h) => h.key === f.share);
  const typed = f.otherShare.trim();
  const code = typed.toUpperCase();
  // The share a check is of, while what it filled in is as it was: by the key that settles the check.
  const given = f.shareKey && typed === plainKey(f.shareKey) ? f.shareKey : '';
  // A whole name typed in is its name as well: a code is in capitals, with no space in it.
  const name = f.otherName.trim() || (!given && /[a-z\s]/.test(typed) && !ISIN.test(code) ? typed : '');
  const share = known
    ? { instrumentKey: known.key, name: known.name, ...(known.isin ? { isin: known.isin } : {}) }
    : { instrumentKey: given || (ISIN.test(code) ? code : typed), ...(ISIN.test(code) ? { isin: code } : {}), ...(name ? { name } : {}) };
  need(f.share !== '', 'share', 'Choose the share or fund.');
  if (f.share === OTHER) need(typed !== '', 'otherShare', 'Give its ISIN, its ticker or its whole name.');
  need(f.date !== '', 'date', 'Give the day.');
  need(f.date <= now, 'date', NOT_YET);
  const most = () => need((f.units ?? 0) <= MOST.units, 'units', 'That is more units than there can be.');
  const units = () => {
    need(positive(f.units), 'units', 'Give a number more than 0.');
    most();
  };
  /** The share that came of it, named as the holding is. */
  const came = () => {
    const listed = holdings.find((h) => h.key === f.newShare);
    const said = f.newOther.trim();
    const isin = ISIN.test(said.toUpperCase()) ? said.toUpperCase() : undefined;
    const called = f.newOtherName.trim() || (/[a-z\s]/.test(said) && !isin ? said : '');
    need(f.newShare !== '', 'newShare', 'Choose the new share.');
    if (f.newShare === OTHER) need(said !== '', 'newOther', 'Give its ISIN, its ticker or its whole name.');
    const made = listed ? { newInstrumentKey: listed.key, newName: listed.name, ...(listed.isin ? { newIsin: listed.isin } : {}) } : { newInstrumentKey: isin ?? said, ...(isin ? { newIsin: isin } : {}), ...(called ? { newName: called } : {}) };
    need(!made.newInstrumentKey || made.newInstrumentKey !== share.instrumentKey, f.newShare === OTHER ? 'newOther' : 'newShare', 'Choose another share than the one it came from.');
    return made;
  };
  const worth = (field: 'newValue' | 'keptValue', text: string) => {
    need(positive(f[field]), field, text);
    pence(field);
  };
  let input: (() => CgtAdjustmentInput) | undefined;
  switch (f.kind) {
    case 'opening_pool':
      units();
      need(amount(f.cost), 'cost', 'Give what they cost. It can be 0 only if they cost nothing.');
      pence('cost');
      input = () => ({ kind: 'opening_pool', ...share, asOf: f.date, units: f.units!, allowableCostGbp: f.cost!, ...(f.whole ? { whole: true } : {}), ...note });
      break;
    case 'stock_split':
      need(positive(f.ratioTo), 'ratioTo', 'Give a number more than 0.');
      need(positive(f.ratioFrom), 'ratioFrom', 'Give a number more than 0.');
      for (const side of ['ratioTo', 'ratioFrom'] as const) need((f[side] ?? 0) <= MOST.ratio, side, 'That is more shares than a split can be of.');
      need(f.ratioTo === undefined || f.ratioTo !== f.ratioFrom, 'ratioTo', 'A split gives a different number of shares from the old ones.');
      input = () => ({ kind: 'stock_split', ...share, date: f.date, ratioFrom: f.ratioFrom!, ratioTo: f.ratioTo!, ...note });
      break;
    case 'notional_distribution':
    case 'excess_reportable_income':
      need(positive(f.amount), 'amount', 'Give an amount more than 0.');
      pence('amount');
      input = () => ({ kind: f.kind as 'notional_distribution' | 'excess_reportable_income', ...share, date: f.date, amountGbp: f.amount!, ...note });
      break;
    case 'manual_disposal':
      units();
      need(amount(f.proceeds), 'proceeds', 'Give what it raised.');
      for (const field of ['proceeds', 'fees', 'cost'] as const) pence(field);
      for (const field of ['fees', 'cost'] as const) need((f[field] ?? 0) >= 0, field, 'Give an amount of 0 or more, or leave it empty.');
      need((f.fees ?? 0) <= (f.proceeds ?? Infinity), 'fees', 'The costs of selling are more than it raised.');
      input = () => ({ kind: 'manual_disposal', ...share, date: f.date, units: f.units!, proceedsGbp: f.proceeds!, ...(f.fees !== undefined ? { feesGbp: f.fees } : {}), ...(f.cost !== undefined ? { allowableCostGbp: f.cost } : {}), ...note });
      break;
    case 'return_of_capital':
      need(positive(f.amount), 'amount', 'Give an amount more than 0.');
      pence('amount');
      need(f.keptValue !== undefined || (f.amount ?? 0) <= ALWAYS_SMALL, 'keptValue', 'Give what the holding was worth just after it, as this is over £3,000.');
      need((f.keptValue ?? 0) >= 0, 'keptValue', 'Give an amount of 0 or more, or leave it empty.');
      pence('keptValue');
      input = () => ({ kind: 'return_of_capital', ...share, date: f.date, amountGbp: f.amount!, ...(f.keptValue !== undefined ? { valueAfterGbp: f.keptValue } : {}), ...note });
      break;
    case 'equalisation':
      need(positive(f.amount), 'amount', 'Give an amount more than 0.');
      pence('amount');
      input = () => ({ kind: 'equalisation', ...share, date: f.date, amountGbp: f.amount!, ...note });
      break;
    case 'share_exchange': {
      const to = came();
      units();
      need(f.cash === undefined || f.cash >= 0, 'cash', 'Give an amount of 0 or more, or leave it empty.');
      pence('cash');
      if (positive(f.cash) || f.newValue !== undefined) worth('newValue', 'Give what the new shares were worth that day: the cost is shared by it.');
      input = () => ({ kind: 'share_exchange', ...share, date: f.date, ...to, units: f.units!, ...(f.newValue !== undefined ? { newValueGbp: f.newValue } : {}), ...(positive(f.cash) ? { cashGbp: f.cash } : {}), ...note });
      break;
    }
    case 'demerger': {
      const to = came();
      units();
      worth('newValue', 'Give what the new shares were worth on their first day.');
      worth('keptValue', 'Give what the shares you kept were worth that day.');
      input = () => ({ kind: 'demerger', ...share, date: f.date, ...to, units: f.units!, newValueGbp: f.newValue!, keptValueGbp: f.keptValue!, ...note });
      break;
    }
    case 'spouse_transfer_in':
      units();
      need(amount(f.cost), 'cost', 'Give what they cost your partner. It can be 0 only if they cost nothing.');
      pence('cost');
      input = () => ({ kind: 'spouse_transfer_in', ...share, date: f.date, units: f.units!, allowableCostGbp: f.cost!, ...note });
      break;
    case 'spouse_transfer_out':
      units();
      input = () => ({ kind: 'spouse_transfer_out', ...share, date: f.date, units: f.units!, ...note });
      break;
    case 'account_transfer':
      units();
      need(Boolean(f.fromAccountId || f.toAccountId), 'fromAccountId', 'Choose the account they left, the one they came to, or both.');
      need(!f.fromAccountId || f.fromAccountId !== f.toAccountId, 'toAccountId', 'Choose another account than the one they left.');
      input = () => ({ kind: 'account_transfer', ...share, date: f.date, units: f.units!, ...(f.fromAccountId ? { fromAccountId: f.fromAccountId } : {}), ...(f.toAccountId ? { toAccountId: f.toAccountId } : {}), ...note });
      break;
    case 'confirmed_holding':
      need(amount(f.units), 'units', 'Give how many it held, or 0 for none.');
      most();
      need(Boolean(f.accountId), 'accountId', 'Choose the account.');
      input = () => ({ kind: 'confirmed_holding', ...share, date: f.date, accountId: f.accountId, units: f.units!, ...note });
      break;
  }
  return Object.keys(errors).length ? { errors } : { input: input() };
}

/** A day's exchange rate, as it is typed. */
export interface RateForm {
  currency: string;
  date: string;
  /** Pounds for one unit. */
  rate?: number | undefined;
  source: string;
}
export type RateErrors = Partial<Record<keyof RateForm, string>>;

const RATE_BOUNDS = { least: 0.000001, most: 100 } as const;
const ISO_CURRENCIES = typeof Intl.supportedValuesOf === 'function' ? new Set(Intl.supportedValuesOf('currency')) : null;

/** The rate as the API takes it, or what is still to put right. */
export function rateInput(f: RateForm, now = today()): { input: { currency: string; date: string; rate: number; source?: string } } | { errors: RateErrors } {
  const errors: RateErrors = {};
  const currency = f.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) errors.currency = 'Give its 3-letter code, such as USD.';
  else if (currency === 'GBP' || currency === 'GBX') errors.currency = 'Pounds need no rate.';
  else if (ISO_CURRENCIES && !ISO_CURRENCIES.has(currency)) errors.currency = 'Give a real 3-letter currency code, such as USD.';
  if (!f.date) errors.date = 'Give the day.';
  else if (f.date > now) errors.date = NOT_YET;
  if (!positive(f.rate)) errors.rate = 'Give a number more than 0.';
  else if (f.rate < RATE_BOUNDS.least || f.rate > RATE_BOUNDS.most) errors.rate = `Give how many pounds one unit was worth (between ${RATE_BOUNDS.least} and ${RATE_BOUNDS.most}).`;
  return Object.keys(errors).length ? { errors } : { input: { currency, date: f.date, rate: f.rate!, ...(f.source.trim() ? { source: f.source.trim() } : {}) } };
}

/** The accounts whose gains are taxed: `isCgtAccount` of shared/trades.ts, which brings the server's schemas with it. A test holds the two together. */
export function taxable(a: Pick<Account, 'type'> & Partial<Pick<Account, 'balanceMode' | 'companyId'>>): boolean {
  const meta = ACCOUNT_TYPE_META[a.type];
  if (a.companyId || a.type === 'crypto' || meta.isa || meta.pension || meta.liability) return false;
  return a.type === 'gia' || (balanceModeOf(a) === 'market' && !['property', 'other_asset', 'state_pension', 'db_pension'].includes(a.type));
}

/** The day a record is of, for the order they are listed in: the newest first, and losses by the end of their year. */
export const dayOf = (a: CgtAdjustment): string => (a.kind === 'prior_loss' ? `${Number(a.taxYear.slice(0, 4)) + 1}-04-05` : a.kind === 'opening_pool' ? a.asOf : a.date);
