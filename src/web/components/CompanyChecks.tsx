// What a company's ledger asks of you, in words: said on its Books tab, and wherever a check stops
// something (its accounts for a period, a VAT return).

import type { ReactNode } from 'react';
import type { LedgerCheck } from '../../shared/api';
import { formatDate } from '../../shared/dates';
import { FIXED_ASSET_CLASS_META, ledgerName } from '../../shared/ledger';
import { PrivateText } from './Private';
import { Money } from './ui';

export const CHECK_TITLES: Record<LedgerCheck['kind'], string> = {
  uncoded: 'Not coded yet: posted to suspense',
  'coding-invalid': 'Coded where it does not fit',
  'bank-not-imported': 'A loan of yours with no company row: posted against the company’s bank not imported',
  'transfer-unmatched': 'One leg of a transfer between its accounts, the other not there',
  'foreign-currency': 'In another currency: the books are kept in pounds, so it is not posted',
  'possible-double-count': 'Maybe the same money twice: a loan of yours and a company row on the loan, not linked',
  'link-invalid': 'A link that does not fit',
  'journal-invalid': 'A journal that does not fit',
  'vat-unregistered': 'VAT on a day the company was not registered for it',
  reg111: 'VAT claimed from before registration, out of time (VAT Regulations 1995 reg 111)',
  'reverse-charge-rate': 'A reverse charge whose VAT is not the standard rate on the amount',
  'vat-no-invoice': 'VAT you paid claimed without an invoice addressed to the company',
  'journal-double-count': 'Maybe the same money twice: a journal on your loan and a row of yours for the same',
  'loan-balance-differs': 'A balance recorded on your director’s loan the books do not add up to',
  unbalanced: 'Postings that do not add up (please report this)',
  'no-depreciation-policy': 'A fixed asset with no life: give it one, or a depreciation policy for its class (Settings)',
  'fixed-asset-unmarked': 'Posted to a fixed asset’s cost without saying what it is: a debit is an asset (with its life), a credit says which asset it reduces',
  'fixed-asset-invalid': 'A fixed asset, or its depreciation, that does not fit',
  'covers-not-spread': 'A period said on a balance sheet code: posted as it is, not spread over it',
  'dividend-exceeds-reserves': 'A dividend more than the profit and loss reserve on the day it was paid (CA 2006 s830)',
};

export function checkLine(c: LedgerCheck): ReactNode {
  switch (c.kind) {
    case 'uncoded':
    case 'coding-invalid':
    case 'bank-not-imported':
    case 'transfer-unmatched':
    case 'foreign-currency':
      return (
        <>
          {formatDate(c.date)} · <span className="sensitive">{c.description}</span> · <Money value={c.amount} currency={c.kind === 'foreign-currency' ? c.currency : 'GBP'} className="sensitive" />
          {c.kind === 'coding-invalid' && <span className="text-ink-3"> · <PrivateText>{c.problem}</PrivateText></span>}
        </>
      );
    case 'possible-double-count':
      return (
        <>
          {formatDate(c.date)} · <span className="sensitive">{c.description}</span> · <Money value={c.amount} className="sensitive" />: link them if they are the same money
        </>
      );
    case 'link-invalid':
      return <PrivateText>{c.problem}</PrivateText>;
    case 'journal-invalid':
      return <PrivateText>{`${formatDate(c.date)} · ${c.memo}: ${c.problem}`}</PrivateText>;
    case 'vat-no-invoice':
      return (
        <>
          {formatDate(c.date)} · <span className="sensitive">{c.description}</span> · VAT <Money value={c.amount} className="sensitive" />: say the invoice is addressed to the company, or code it without VAT
        </>
      );
    case 'reg111':
      return <PrivateText>{`${formatDate(c.date)}: ${c.problem}`}</PrivateText>;
    case 'reverse-charge-rate':
      return (
        <>
          {formatDate(c.date)} · VAT <Money value={c.amount} className="sensitive" />, where the standard rate gives <Money value={c.expected} className="sensitive" />
        </>
      );
    case 'journal-double-count':
      return (
        <>
          {formatDate(c.date)} · <Money value={c.amount} className="sensitive" /> beside your <span className="sensitive">{c.description}</span>: take one away if they are the same
        </>
      );
    case 'loan-balance-differs':
      return (
        <>
          {formatDate(c.date)}: recorded <Money value={c.recorded} className="sensitive" />, the books <Money value={c.ledger} className="sensitive" /> (a difference of <Money value={c.difference} className="sensitive" />)
        </>
      );
    case 'vat-unregistered':
      return (
        <>
          {formatDate(c.date)} · VAT <Money value={c.amount} className="sensitive" />
        </>
      );
    case 'unbalanced':
      return `${c.source.kind} ${c.source.id}`;
    case 'no-depreciation-policy':
      return (
        <>
          {formatDate(c.date)} · <span className="sensitive">{c.memo}</span> · <Money value={c.amount} className="sensitive" /> ({FIXED_ASSET_CLASS_META[c.class].name.toLowerCase()})
        </>
      );
    case 'fixed-asset-unmarked':
      return (
        <>
          {formatDate(c.date)} · <span className="sensitive">{c.memo}</span> · <Money value={c.amount} className="sensitive" />: code it again with its life, or to what it is
        </>
      );
    case 'fixed-asset-invalid':
      return <PrivateText>{`${formatDate(c.date)}: ${c.problem}`}</PrivateText>;
    case 'dividend-exceeds-reserves':
      return (
        <>
          {formatDate(c.date)} · <Money value={c.amount} className="sensitive" />, with <Money value={c.available} className="sensitive" /> available before it (the reserve that day, this period’s own depreciation and accruals not yet in it)
        </>
      );
    case 'covers-not-spread':
      return (
        <>
          {formatDate(c.date)} · {ledgerName(c.ledger)} · <Money value={c.amount} className="sensitive" />
        </>
      );
  }
}
