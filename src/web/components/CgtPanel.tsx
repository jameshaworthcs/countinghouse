// The Tax year page's Capital gains tab (docs/FORMULAS.md §24): a year's gains on shares and funds held outside ISAs
// and pensions, each disposal down to the shares it was matched with, what is still to settle, what is left of this
// year's exempt amount, and your own records of what no trade says. Loaded only when the tab is opened.

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { CgtAdjustmentsResponse, CgtResponse } from '../../shared/api';
import type { CgtExemptSale } from '../../shared/cgt';
import { useApi } from '../lib/api';
import { useAppData } from '../lib/data';
import { plural } from '../lib/format';
import { CorporateActions } from './cgt/CorporateActions';
import { Checks, CHECKS_ID } from './cgt/Checks';
import { taxable, type Draft } from './cgt/kinds';
import { RateDialog } from './cgt/Rate';
import { ADD_RECORD_ID, RecordDialog, RecordsCard } from './cgt/Records';
import { CgtText, Day, Share, TaxRate, Units } from './cgt/text';
import { DisposalsTable, PoolsTable } from './cgt/Trace';
import { LossesUsedDialog, LossesUsedGiven } from './cgt/LossesUsed';
import { Headlines, Headroom, Limit, ReturnBoxes, TaxWorking } from './cgt/Working';
import { CheckEverything } from './CheckEverything';
import { Button, Callout, Card, EmptyState, LoadState, Money, StaleNote } from './ui';

/** A year's working, with the sales that are in none of it. */
type CgtYearView = CgtResponse & { exempt?: readonly CgtExemptSale[] };

const FRAMING = 'Arithmetic on your records, not tax advice.';

/** Nothing sold, held, given or to settle: what counts, and what could still be worth recording. */
function Nothing({ v, onAdd }: { v: CgtResponse; onAdd: (d: Draft) => void }) {
  const rate = v.rules.rates.at(-1);
  return (
    <Card>
      <EmptyState
        className="py-8"
        title={`Nothing to work out for ${v.taxYear.label}`}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={() => onAdd({ kind: 'prior_loss' })}>Add a loss from an earlier year</Button>
            <Button onClick={() => onAdd({ kind: 'opening_pool' })}>Add an opening holding</Button>
          </div>
        }
      >
        <p>Capital Gains Tax is on shares and funds held outside ISAs and pensions, such as in a general investment account (GIA). Your records have none. What you sell inside an ISA, a Lifetime ISA or a pension is not taxed.</p>
        <p className="mt-2">
          The first <Limit value={v.rules.annualExemptAmount} /> of gains in {v.taxYear.label} is tax-free.
          {rate && <> Above it, shares are taxed at <TaxRate value={rate.lower} /> within the basic rate band and <TaxRate value={rate.higher} /> over it.</>}
        </p>
        <p className="mt-2">{FRAMING}</p>
      </EmptyState>
    </Card>
  );
}

/** Sales of gilts: in none of the figures, and said, so that none looks lost. */
function ExemptSales({ sales }: { sales: readonly CgtExemptSale[] }) {
  return (
    <Card title="Gilts sold: not taxed" description="Gains and losses on UK government bonds are exempt (TCGA 1992 s115(1)(a)), so these are in none of the figures or boxes here. Interest on them is still taxed as income, and so is a profit on a gilt strip." padded={false}>
      <ul className="divide-y divide-line border-t border-line">
        {sales.map((s, i) => (
          <li key={`${s.key}|${s.date}|${i}`} className="px-5 py-3 text-[13px] text-ink-2">
            <Share name={s.name} />
            <Day date={s.date} />: {s.units === null ? 'sold for ' : <><Units value={s.units} unit /> sold for </>}{s.proceeds === null ? <CgtText>an amount not known</CgtText> : <Money value={s.proceeds} />}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** A platform's figures left out as copies: said, so that one that is not a copy is never lost without a word. */
function SkippedCopies({ copies }: { copies: readonly string[] }) {
  return (
    <Callout tone="neutral" title={`${plural(copies.length, 'figure')} left out as ${copies.length === 1 ? 'a copy' : 'copies'}`}>
      <ul className="flex max-w-[75ch] flex-col gap-1 [overflow-wrap:anywhere]">
        {copies.map((text, i) => (
          <li key={i}>
            <CgtText yours>{text}</CgtText>
          </li>
        ))}
      </ul>
      <Link to="/settings#tax-documents" className="no-print mt-2 inline-block font-medium text-accent hover:underline">
        Check in Tax documents
      </Link>
    </Callout>
  );
}

/** Whether a year has nothing in it at all: no sale, no holding, no platform's figure, no loss and no question. */
export const nothingIn = (v: CgtYearView): boolean => !v.exempt?.length && !v.summary.disposals && !v.summary.gains && !v.summary.losses && !v.summary.lossesBroughtForward && !v.losses.check && v.lossesUsedGiven === undefined && !v.pools.length && !v.problems.length && !v.headroom.holdings.length && !v.headroom.left.length;

/** The panel, with what it shows given: the page fetches it, and tests draw it. */
export function CgtView({ v, records, onAdd, onRemoved }: { v: CgtYearView; records: CgtAdjustmentsResponse; onAdd: (d: Draft) => void; onRemoved: () => void }) {
  const { data } = useAppData();
  const accounts = data.accounts.filter(taxable);
  if (nothingIn(v))
    return (
      <div className="flex flex-col gap-5">
        <Nothing v={v} onAdd={onAdd} />
        {records.adjustments.length > 0 && <RecordsCard data={records} onAdd={onAdd} onRemoved={onRemoved} />}
      </div>
    );
  const open = v.pools.filter((p) => p.units > 0);
  const toRecords = () => document.getElementById('cgt-records')?.scrollIntoView({ block: 'start' });
  return (
    <div className="flex flex-col gap-5">
      <CheckEverything text={`${FRAMING} ${v.disclaimer}`} />
      <Headlines v={v} />
      <Checks key={v.taxYear.label} v={v} accounts={accounts} onAdd={onAdd} onRecords={toRecords} />
      {v.lossesUsedGiven !== undefined && <LossesUsedGiven v={v} onChange={onAdd} />}
      {v.skippedCopies.length > 0 && <SkippedCopies copies={v.skippedCopies} />}
      <Card title={`Disposals in ${v.taxYear.label}`} description="All of one share sold on one day is one disposal. Open one to see which shares it was matched with, by HMRC’s rules (HS284)." padded={false}>
        {v.disposals.length ? (
          <DisposalsTable key={v.taxYear.label} disposals={v.disposals} label={`Disposals in ${v.taxYear.label}`} />
        ) : (
          <div className="border-t border-line px-5 py-4">
            <EmptyState compact title={v.summary.disposals || v.summary.gains || v.summary.losses ? 'No sale here says what was sold' : `No ${v.exempt?.length ? 'taxable sales' : 'sales'} recorded in ${v.taxYear.label}`}>
              {v.summary.disposals || v.summary.gains || v.summary.losses ? 'The figures above are a platform’s own, or of sales that do not say how many units. Its export of your transactions says more.' : 'Sales in your taxable accounts are listed here, each with its working.'}
            </EmptyState>
          </div>
        )}
      </Card>
      {v.exempt && v.exempt.length > 0 && <ExemptSales sales={v.exempt} />}
      {v.corporateActions.length > 0 && <CorporateActions list={v.corporateActions} year={v.taxYear.label} />}
      <div className="grid items-start gap-5 lg:grid-cols-2">
        <TaxWorking v={v} />
        <ReturnBoxes v={v} />
      </div>
      {open.length > 0 && (
        <Card title="Section 104 pools" description="What you hold now of each share and fund in your taxable accounts, all together, at its average cost." padded={false}>
          <PoolsTable pools={open} label="Section 104 pools" />
        </Card>
      )}
      <Headroom v={v} onAdd={onAdd} />
      <RecordsCard data={records} onAdd={onAdd} onRemoved={onRemoved} />
    </div>
  );
}

const PANEL_ID = 'cgt-panel';

/**
 * Settling a check, or taking a record away, takes away the button it was done from, and the focus with it. Once the
 * year is worked out again, it goes to the first of the places given that is still there; a button still there keeps it.
 */
function useFocusKept(busy: boolean): (...places: string[]) => void {
  const places = useRef<string[]>([]);
  useEffect(() => {
    if (busy || !places.current.length) return;
    const to = places.current.map((id) => document.getElementById(id)).find((el) => el !== null);
    places.current = [];
    if (!document.activeElement || document.activeElement === document.body) to?.focus();
  }, [busy]);
  return (...ids) => {
    places.current = [...ids, PANEL_ID];
  };
}

export default function CgtPanel({ taxYear }: { taxYear: string }) {
  const { data } = useAppData();
  const year = useApi<CgtYearView>(['cgt', taxYear], `/cgt/${taxYear.replace('/', '-')}`);
  const records = useApi<CgtAdjustmentsResponse>(['cgt', 'adjustments'], '/cgt/adjustments');
  const [draft, setDraft] = useState<Draft | null>(null);
  const keepFocus = useFocusKept(year.isFetching || records.isFetching);
  if (!year.data || !records.data) return <LoadState query={[year, records]} what="your capital gains" />;
  const dialog = { onSaved: () => keepFocus(CHECKS_ID, ADD_RECORD_ID), onClose: () => setDraft(null) };
  return (
    <div id={PANEL_ID} tabIndex={-1} className="outline-none">
      <StaleNote query={[year, records]} className="mb-3" />
      <CgtView v={year.data} records={records.data} onAdd={setDraft} onRemoved={() => keepFocus(ADD_RECORD_ID)} />
      {draft?.kind === 'exchange_rate' ? (
        <RateDialog draft={draft} {...dialog} />
      ) : draft?.kind === 'losses_used' ? (
        <LossesUsedDialog draft={draft} {...dialog} />
      ) : (
        draft && <RecordDialog draft={draft} holdings={records.data.holdings} accounts={data.accounts.filter(taxable)} {...dialog} />
      )}
    </div>
  );
}
