// Your own records for Capital Gains Tax: the list of them, the form for each kind, and taking one away.
// A record is yours alone to change (no token may), and the server checks it against your trades before it is kept.

import { Plus, Trash2 } from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
import type { CgtAdjustmentsResponse } from '../../../shared/api';
import { today } from '../../../shared/dates';
import type { Account, CgtAdjustment } from '../../../shared/schema';
import { TAX_YEAR_PARAMS, taxYear, taxYearOf } from '../../../shared/uk';
import { api, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { Button, Callout, Card, Checkbox, Dialog, EmptyState, Field, IconButton, Input, Money, NumberInput, Select, useToast } from '../ui';
import { FormProblems, useFailedTries } from './form';
import { dayOf, formInput, KIND_GROUPS, KINDS, OTHER, plainKey, startForm, type CgtKind, type FormErrors, type RecordDraft, type RecordForm } from './kinds';
import { CgtText, Day, Units } from './text';

type Holdings = CgtAdjustmentsResponse['holdings'];
/** Where the focus goes once a record is taken away, and its own button with it. */
export const ADD_RECORD_ID = 'cgt-add-record';

/** What the server said of a record it would not keep, with its amounts, days and shares hidden in privacy mode, and a share named as you would. */
export function RecordError({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <Callout tone="bad" title="Not saved">
      <CgtText>{error.message.replace(/“[^“”]+”/g, (said) => `“${plainKey(said.slice(1, -1))}”`)}</CgtText>
    </Callout>
  );
}

const joint = 'Your own share, if the account is joint.';

/** The fields of one kind of record. */
export function RecordFields({ form, errors, holdings, accounts, onChange }: { form: RecordForm; errors: FormErrors; holdings: Holdings; accounts: readonly Account[]; onChange: (next: RecordForm) => void }) {
  const set = <K extends keyof RecordForm>(key: K) => (v: RecordForm[K]) => onChange({ ...form, [key]: v });
  const { kind } = form;
  const number = (key: 'units' | 'cost' | 'proceeds' | 'fees' | 'amount' | 'cash' | 'newValue' | 'keptValue' | 'ratioTo' | 'ratioFrom', label: string, hint?: ReactNode) => (
    <Field label={label} hint={hint} error={errors[key]}>
      <NumberInput value={form[key]} onValue={set(key)} className="tabular-nums" />
    </Field>
  );
  const day = (label: string, hint?: ReactNode) => (
    <Field label={label} hint={hint} error={errors.date}>
      <Input type="date" className="sensitive tabular-nums" value={form.date} max={today()} onChange={(e) => set('date')(e.target.value)} />
    </Field>
  );
  const account = (key: 'accountId' | 'fromAccountId' | 'toAccountId', label: string, none: string) => (
    <Field label={label} error={errors[key]}>
      <Select value={form[key]} onChange={(e) => set(key)(e.target.value)}>
        <option value="">{none}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </Select>
    </Field>
  );
  const now = taxYearOf(today()).startYear;
  const first = TAX_YEAR_PARAMS[0]!.from;
  return (
    <div className="flex flex-col gap-4">
      <Field label="What it is" hint={KINDS[kind].what}>
        <Select data-autofocus value={kind} onChange={(e) => onChange({ ...form, kind: e.target.value as CgtKind })}>
          {KIND_GROUPS.map((g) => (
            <optgroup key={g.label} label={g.label}>
              {g.kinds.map((k) => (
                <option key={k} value={k}>
                  {KINDS[k].label}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
      </Field>

      {kind !== 'prior_loss' && (
        <div className="flex flex-col gap-3">
          <Field label="Share or fund" error={errors.share}>
            <Select value={form.share} onChange={(e) => set('share')(e.target.value)}>
              <option value="">Choose…</option>
              {holdings.map((h) => (
                <option key={h.key} value={h.key}>
                  {h.isin ? `${h.name} (${h.isin})` : h.name}
                </option>
              ))}
              <option value={OTHER}>One not listed here…</option>
            </Select>
          </Field>
          {form.share === OTHER && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="ISIN, ticker or name" error={errors.otherShare}>
                <Input value={form.otherShare} maxLength={200} onChange={(e) => set('otherShare')(e.target.value)} />
              </Field>
              <Field label="Its name, if that is a code">
                <Input value={form.otherName} maxLength={300} onChange={(e) => set('otherName')(e.target.value)} />
              </Field>
            </div>
          )}
        </div>
      )}

      {(kind === 'share_exchange' || kind === 'demerger') && (
        <>
          <Field label="New share" error={errors.newShare}>
            <Select value={form.newShare} onChange={(e) => set('newShare')(e.target.value)}>
              <option value={OTHER}>One not listed here…</option>
              {holdings.map((h) => (
                <option key={h.key} value={h.key}>
                  {h.isin ? `${h.name} (${h.isin})` : h.name}
                </option>
              ))}
            </Select>
          </Field>
          {form.newShare === OTHER && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="New share’s ISIN, ticker or name" error={errors.newOther}>
                <Input value={form.newOther} maxLength={200} onChange={(e) => set('newOther')(e.target.value)} />
              </Field>
              <Field label="New share’s name, if that is a code">
                <Input value={form.newOtherName} maxLength={300} onChange={(e) => set('newOtherName')(e.target.value)} />
              </Field>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {day(kind === 'share_exchange' ? 'Exchanged on' : 'First priced apart on')}
            {number('units', 'New shares you got', joint)}
            {kind === 'share_exchange' && number('cash', 'Money that came too (£), if any')}
            {number('newValue', kind === 'share_exchange' ? 'New shares worth (£)' : 'New shares worth that day (£)', kind === 'share_exchange' ? 'All of them that day. Needed only if money came too' : 'All of them, at that day’s price')}
            {kind === 'demerger' && number('keptValue', 'Shares you kept worth that day (£)', 'All of them, at that day’s price')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">
            {kind === 'share_exchange'
              ? 'Takes all you hold of the old share in your taxable accounts. All in money is a sale instead. Loan notes that came too are not worked out.'
              : 'Only the split between the two values counts. The company’s own notice to shareholders often gives it. If money came for part of a share, add it as a return of capital on the new share.'}
          </p>
        </>
      )}
      {kind === 'return_of_capital' && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {day('First priced without it on')}
            {number('amount', 'Amount (£)', joint)}
            {number('keptValue', 'Holding worth just after (£)', 'Needed if the amount is over £3,000')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">Not for anything taxed as a dividend. Up to £3,000, or 5% of what the holding was worth, comes off what it cost. More is a disposal of part of it.</p>
        </>
      )}
      {kind === 'equalisation' && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {day('Paid on')}
            {number('amount', 'Equalisation (£)', joint)}
          </div>
          <p className="-mt-2 text-xs text-ink-3">The distribution’s tax voucher gives it apart from the income. Leave it out of your dividends and interest.</p>
        </>
      )}
      {(kind === 'spouse_transfer_in' || kind === 'spouse_transfer_out') && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {day('Given on')}
            {number('units', 'Units')}
            {kind === 'spouse_transfer_in' && number('cost', 'What they cost your partner (£)', 'As your partner’s own pool has it')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">For partners living together, and for up to 3 tax years after the one you separate in, or under a divorce agreement or order. Otherwise it is a sale at what they were worth.</p>
        </>
      )}
      {kind === 'opening_pool' && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {day('Held on')}
            {number('units', 'Units')}
            {number('cost', 'What they cost (£)')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">Counted from the start of that day, so date it before the first sale it covers. Put the costs of buying them in what they cost. {joint}</p>
          <Checkbox checked={form.whole} onChange={set('whole')} label="This is all you held of it that day, across your taxable accounts" />
        </>
      )}
      {kind === 'stock_split' && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            {day('On')}
            {number('ratioTo', 'New shares')}
            {number('ratioFrom', 'For every old')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">2 new for every 1 old is a split. 1 new for every 10 old is a consolidation.</p>
        </>
      )}
      {(kind === 'notional_distribution' || kind === 'excess_reportable_income') && (
        <div className="grid gap-3 sm:grid-cols-2">
          {day(kind === 'notional_distribution' ? 'Paid into the fund on' : 'Fund distribution date')}
          {number('amount', 'Amount (£)', joint)}
        </div>
      )}
      {kind === 'manual_disposal' && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {day('Sold on')}
            {number('units', 'Units')}
            {number('proceeds', 'What it raised (£)', 'Before the costs of selling')}
            {number('fees', 'Costs of selling (£), if any')}
            {number('cost', 'What they cost (£), if not in your records', 'Leave empty to work it out from the pool')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">{joint}</p>
        </>
      )}
      {kind === 'account_transfer' && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            {account('fromAccountId', 'From', 'An account that is not here')}
            {account('toAccountId', 'To', 'An account that is not here')}
            {day('Moved on')}
            {number('units', 'Units')}
          </div>
          <p className="-mt-2 text-xs text-ink-3">Between taxable accounts only. Shares put into an ISA or a pension are sold first, for tax: add that as a sale.</p>
        </>
      )}
      {kind === 'confirmed_holding' && (
        <div className="grid gap-3 sm:grid-cols-3">
          {account('accountId', 'Account', 'Choose…')}
          {day('At the end of')}
          {number('units', 'Units it held', 'All the account’s, as its platform counts them')}
        </div>
      )}
      {kind === 'prior_loss' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Tax year of the loss" error={errors.taxYear}>
            <Select value={form.taxYear} onChange={(e) => set('taxYear')(e.target.value)}>
              <option value="">Choose…</option>
              {Array.from({ length: now - first + 1 }, (_, i) => taxYear(now - i).label).map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </Select>
          </Field>
          {number('amount', 'Loss not used by its end (£)')}
        </div>
      )}
      <Field label="Note, if you like">
        <Input className="sensitive" value={form.note} maxLength={500} placeholder="Where it comes from" onChange={(e) => set('note')(e.target.value)} />
      </Field>
    </div>
  );
}

/** The dialog that adds one, opened with what is known filled in. */
export function RecordDialog({ draft, holdings, accounts, onSaved, onClose }: { draft: RecordDraft; holdings: Holdings; accounts: readonly Account[]; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState(() => startForm(draft, holdings, accounts));
  const [errors, setErrors] = useState<FormErrors>({});
  const [tries, failed] = useFailedTries(ref);
  const save = useApiMutation((body: Record<string, unknown>) => api('/cgt/adjustments', { method: 'POST', body }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Saved. The year is worked out again.' });
      onSaved();
      onClose();
    },
  });
  const submit = () => {
    const result = formInput(form, holdings);
    setErrors('errors' in result ? result.errors : {});
    if ('input' in result) save.mutate(result.input);
    else failed();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add a capital gains record"
      description="What no trade in your records says. Only you can add or remove one."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" saves type="submit" form={id} loading={save.isPending}>
            Save
          </Button>
        </>
      }
    >
      <form
        id={id}
        ref={ref}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col gap-4"
      >
        <RecordFields
          form={form}
          errors={errors}
          holdings={holdings}
          accounts={accounts}
          onChange={(next) => {
            setForm(next);
            // What was wrong with a field is said again only when it is saved again.
            if (Object.keys(errors).length) setErrors({});
            if (save.error) save.reset();
          }}
        />
        <FormProblems count={Object.keys(errors).length} tries={tries} />
        <RecordError error={save.error} />
      </form>
    </Dialog>
  );
}

/** A record in a line, by its kind. */
function RecordWords({ a }: { a: CgtAdjustment }) {
  const { accountName } = useAppData();
  const place = (id: string | undefined) => (id ? accountName(id) : 'an account that is not here');
  switch (a.kind) {
    case 'opening_pool':
      return <><Units value={a.units} unit /> held on <Day date={a.asOf} />, which cost <Money value={a.allowableCostGbp} />{a.whole && '. All you held of it that day'}</>;
    case 'stock_split':
      return <><Units value={a.ratioTo} /> new for every <Units value={a.ratioFrom} /> old, on <Day date={a.date} /></>;
    case 'notional_distribution':
    case 'excess_reportable_income':
      return <><Money value={a.amountGbp} /> on <Day date={a.date} /></>;
    case 'manual_disposal':
      return (
        <>
          <Units value={a.units} unit /> sold on <Day date={a.date} /> for <Money value={a.proceedsGbp} />
          {a.feesGbp !== undefined && <>, less <Money value={a.feesGbp} /> of costs</>}
          {a.allowableCostGbp !== undefined && <>. They cost <Money value={a.allowableCostGbp} />, as you gave it</>}
        </>
      );
    case 'account_transfer':
      return <><Units value={a.units} unit /> on <Day date={a.date} />, from {place(a.fromAccountId)} to {place(a.toAccountId)}</>;
    case 'confirmed_holding':
      return <>{place(a.accountId)} held <Units value={a.units} unit /> at the end of <Day date={a.date} /></>;
    case 'prior_loss':
      return <><Money value={a.amountGbp} /> from {a.taxYear}, not used by its end</>;
    case 'return_of_capital':
      return <><Money value={a.amountGbp} /> on <Day date={a.date} />{a.valueAfterGbp !== undefined && <>, with the holding worth <Money value={a.valueAfterGbp} /> after it</>}</>;
    case 'equalisation':
      return <><Money value={a.amountGbp} /> on <Day date={a.date} /></>;
    case 'share_exchange':
      return (
        <>
          All of it for <Units value={a.units} unit /> of {a.newName ?? plainKey(a.newInstrumentKey)} on <Day date={a.date} />
          {a.newValueGbp !== undefined && <>, worth <Money value={a.newValueGbp} /></>}
          {a.cashGbp !== undefined && <>, and <Money value={a.cashGbp} /> in money</>}
        </>
      );
    case 'demerger':
      return (
        <>
          <Units value={a.units} unit /> of {a.newName ?? plainKey(a.newInstrumentKey)} came on <Day date={a.date} />, worth <Money value={a.newValueGbp} /> beside <Money value={a.keptValueGbp} /> of what you kept
        </>
      );
    case 'spouse_transfer_in':
      return <><Units value={a.units} unit /> on <Day date={a.date} />, at your partner’s cost of <Money value={a.allowableCostGbp} /></>;
    case 'spouse_transfer_out':
      return <><Units value={a.units} unit /> on <Day date={a.date} />, at what they cost you</>;
  }
}

const nameOf = (a: CgtAdjustment, holdings: Holdings): string | undefined => (a.kind === 'prior_loss' ? undefined : (a.name ?? holdings.find((h) => h.key === a.instrumentKey)?.name ?? plainKey(a.instrumentKey)));

function RemoveDialog({ a, holdings, onRemoved, onClose }: { a: CgtAdjustment; holdings: Holdings; onRemoved: () => void; onClose: () => void }) {
  const toast = useToast();
  const remove = useApiMutation((id: string) => api(`/cgt/adjustments/${encodeURIComponent(id)}`, { method: 'DELETE' }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Removed. The year is worked out again.' });
      onRemoved();
      onClose();
    },
  });
  const name = nameOf(a, holdings);
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Remove this record?"
      description="Every year it counts in is worked out again without it."
      footer={
        <>
          <Button onClick={onClose}>Keep it</Button>
          <Button variant="danger" loading={remove.isPending} onClick={() => remove.mutate(a.id)}>
            Remove
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <div>
          <div className="font-medium text-ink">{KINDS[a.kind].label}{name && ` · ${name}`}</div>
          <div className="mt-0.5 text-ink-2"><RecordWords a={a} /></div>
        </div>
        {remove.error && (
          <Callout tone="bad" title="Not removed">
            <CgtText>{remove.error.message}</CgtText>
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

/** Every record you have given, the newest day first. */
export function RecordsCard({ data, onAdd, onRemoved }: { data: CgtAdjustmentsResponse; onAdd: (d: RecordDraft) => void; onRemoved: () => void }) {
  const [removing, setRemoving] = useState<CgtAdjustment | null>(null);
  const list = [...data.adjustments].sort((a, b) => dayOf(b).localeCompare(dayOf(a)));
  return (
    <Card
      id="cgt-records"
      className="scroll-mt-20"
      title="Your capital gains records"
      description="What no trade says: holdings from before your records, moves, corporate actions, transfers between spouses, sales, losses and fund income."
      actions={
        <Button id={ADD_RECORD_ID} size="sm" className="no-print scroll-mt-20" icon={<Plus className="size-3.5" />} onClick={() => onAdd({ kind: 'opening_pool' })}>
          Add a record
        </Button>
      }
      padded={false}
    >
      {list.length ? (
        <ul className="divide-y divide-line border-t border-line">
          {list.map((a) => {
            const name = nameOf(a, data.holdings);
            return (
              <li key={a.id} className="flex items-start gap-3 px-5 py-3">
                <div className="min-w-0 flex-1 text-[13px]">
                  <div className="text-sm font-medium [overflow-wrap:anywhere] text-ink">
                    {name ?? KINDS[a.kind].label}
                    {name && <span className="font-normal text-ink-3"> · {KINDS[a.kind].label}</span>}
                  </div>
                  <div className="mt-0.5 max-w-[75ch] [overflow-wrap:anywhere] text-ink-2">
                    <RecordWords a={a} />
                  </div>
                  <div className="mt-0.5 text-xs [overflow-wrap:anywhere] text-ink-3">
                    {/* Your own words can say any figure in any way: all of it is hidden, as it is where it is typed. */}
                    {a.note && <><span className="sensitive">{a.note}</span> · </>}Added <Day date={a.createdAt.slice(0, 10)} />
                  </div>
                </div>
                <IconButton label={`Remove ${KINDS[a.kind].label.toLowerCase()}${name ? `: ${name}` : ''}`} className="no-print -my-1 -mr-2" onClick={() => setRemoving(a)}>
                  <Trash2 className="size-4" />
                </IconButton>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="border-t border-line px-5 py-4">
          <EmptyState compact title="None yet">
            Add one when a check above asks for it, or when you held shares before your records start.
          </EmptyState>
        </div>
      )}
      {removing && <RemoveDialog a={removing} holdings={data.holdings} onRemoved={onRemoved} onClose={() => setRemoving(null)} />}
    </Card>
  );
}
