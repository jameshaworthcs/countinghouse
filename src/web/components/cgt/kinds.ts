// The records of yours the Capital Gains working needs and no trade gives (cgt.json, docs/DATA_FORMAT.md): what each
// kind is called, the form it is typed into, and that form as the API takes it. Pure, so tests read it.

import { ACCOUNT_TYPE_META, balanceModeOf } from '../../../shared/accounts';
import type { CgtAdjustmentsResponse } from '../../../shared/api';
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
};

/** The kinds as the form lists them, by what they are about. */
export const KIND_GROUPS: { label: string; kinds: CgtKind[] }[] = [
  { label: 'What you held', kinds: ['opening_pool', 'account_transfer', 'confirmed_holding', 'stock_split'] },
  { label: 'Sales and losses', kinds: ['manual_disposal', 'prior_loss'] },
  { label: 'Fund income', kinds: ['notional_distribution', 'excess_reportable_income'] },
];

/** In the share's list: one that is not on it. */
export const OTHER = '__other';

/** Every field any kind has. A number not typed yet is not there: nothing is taken to be 0. */
export interface RecordForm {
  kind: CgtKind;
  /** A key from the list of holdings, OTHER, or '' for not chosen. */
  share: string;
  otherShare: string;
  otherName: string;
  date: string;
  units?: number | undefined;
  cost?: number | undefined;
  proceeds?: number | undefined;
  fees?: number | undefined;
  amount?: number | undefined;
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

/** An empty form with what is known filled in: the only account there is, when there is one. */
export function startForm(draft: RecordDraft, holdings: CgtAdjustmentsResponse['holdings'], accounts: readonly Pick<Account, 'id'>[]): RecordForm {
  const { share, ...rest } = draft;
  // A holding known only by a problem's key is typed in as one of none on the list.
  const listed = share && holdings.some((h) => h.key === share);
  return {
    otherShare: share && !listed ? share : '',
    otherName: '',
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

/** The form as the API takes it; or what is still to fill in, by field. The server checks the rest. */
export function formInput(f: RecordForm, holdings: CgtAdjustmentsResponse['holdings']): { input: CgtAdjustmentInput } | { errors: FormErrors } {
  const errors: FormErrors = {};
  const need = (ok: boolean, field: keyof RecordForm, text: string) => {
    if (!ok) errors[field] = text;
  };
  const note = f.note.trim() ? { note: f.note.trim() } : {};
  if (f.kind === 'prior_loss') {
    need(Boolean(f.taxYear), 'taxYear', 'Choose the tax year.');
    need(positive(f.amount), 'amount', 'Give the loss, as a number more than 0.');
    return Object.keys(errors).length ? { errors } : { input: { kind: f.kind, taxYear: f.taxYear, amountGbp: f.amount!, ...note } };
  }

  const known = holdings.find((h) => h.key === f.share);
  const typed = f.otherShare.trim();
  const code = typed.toUpperCase();
  // A whole name typed in is its name as well: a code is in capitals, with no space in it.
  const name = f.otherName.trim() || (/[a-z\s]/.test(typed) && !ISIN.test(code) ? typed : '');
  const share = known
    ? { instrumentKey: known.key, name: known.name, ...(known.isin ? { isin: known.isin } : {}) }
    : { instrumentKey: ISIN.test(code) ? code : typed, ...(ISIN.test(code) ? { isin: code } : {}), ...(name ? { name } : {}) };
  need(f.share !== '', 'share', 'Choose the share or fund.');
  if (f.share === OTHER) need(typed !== '', 'otherShare', 'Give its ISIN, its ticker or its whole name.');
  need(f.date !== '', 'date', 'Give the day.');
  const units = () => need(positive(f.units), 'units', 'Give a number more than 0.');
  let input: (() => CgtAdjustmentInput) | undefined;
  switch (f.kind) {
    case 'opening_pool':
      units();
      need(amount(f.cost), 'cost', 'Give what they cost. It can be 0 only if they cost nothing.');
      input = () => ({ kind: 'opening_pool', ...share, asOf: f.date, units: f.units!, allowableCostGbp: f.cost!, ...(f.whole ? { whole: true } : {}), ...note });
      break;
    case 'stock_split':
      need(positive(f.ratioTo), 'ratioTo', 'Give a number more than 0.');
      need(positive(f.ratioFrom), 'ratioFrom', 'Give a number more than 0.');
      input = () => ({ kind: 'stock_split', ...share, date: f.date, ratioFrom: f.ratioFrom!, ratioTo: f.ratioTo!, ...note });
      break;
    case 'notional_distribution':
    case 'excess_reportable_income':
      need(positive(f.amount), 'amount', 'Give an amount more than 0.');
      input = () => ({ kind: f.kind as 'notional_distribution' | 'excess_reportable_income', ...share, date: f.date, amountGbp: f.amount!, ...note });
      break;
    case 'manual_disposal':
      units();
      need(amount(f.proceeds), 'proceeds', 'Give what it raised.');
      input = () => ({ kind: 'manual_disposal', ...share, date: f.date, units: f.units!, proceedsGbp: f.proceeds!, ...(f.fees !== undefined ? { feesGbp: f.fees } : {}), ...(f.cost !== undefined ? { allowableCostGbp: f.cost } : {}), ...note });
      break;
    case 'account_transfer':
      units();
      need(Boolean(f.fromAccountId || f.toAccountId), 'fromAccountId', 'Choose the account they left, the one they came to, or both.');
      input = () => ({ kind: 'account_transfer', ...share, date: f.date, units: f.units!, ...(f.fromAccountId ? { fromAccountId: f.fromAccountId } : {}), ...(f.toAccountId ? { toAccountId: f.toAccountId } : {}), ...note });
      break;
    case 'confirmed_holding':
      need(amount(f.units), 'units', 'Give how many it held, or 0 for none.');
      need(Boolean(f.accountId), 'accountId', 'Choose the account.');
      input = () => ({ kind: 'confirmed_holding', ...share, date: f.date, accountId: f.accountId, units: f.units!, ...note });
      break;
  }
  return Object.keys(errors).length ? { errors } : { input: input() };
}

/** The accounts whose gains are taxed: `isCgtAccount` of shared/trades.ts, which brings the server's schemas with it. A test holds the two together. */
export function taxable(a: Pick<Account, 'type'> & Partial<Pick<Account, 'balanceMode' | 'companyId'>>): boolean {
  const meta = ACCOUNT_TYPE_META[a.type];
  if (a.companyId || a.type === 'crypto' || meta.isa || meta.pension || meta.liability) return false;
  return a.type === 'gia' || (balanceModeOf(a) === 'market' && !['property', 'other_asset', 'state_pension', 'db_pension'].includes(a.type));
}

/** The day a record is of, for the order they are listed in: the newest first, and losses by the end of their year. */
export const dayOf = (a: CgtAdjustment): string => (a.kind === 'prior_loss' ? `${Number(a.taxYear.slice(0, 4)) + 1}-04-05` : a.kind === 'opening_pool' ? a.asOf : a.date);
