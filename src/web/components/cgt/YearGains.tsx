// A tax year's gains and losses typed in as totals, where its own sales cannot be worked out here: they say how much
// of earlier losses it used. They are kept as boxes 26 and 27 of its return, for a year with no forms here too.

import { useId, useRef, useState } from 'react';
import type { CgtResponse } from '../../../shared/api';
import { isMoney } from '../../../shared/money';
import { api, useApiMutation } from '../../lib/api';
import { Button, Callout, Dialog, Field, Money, NumberInput, useToast } from '../ui';
import { FormProblems, useFailedTries } from './form';
import type { Draft, YearGainsDraft } from './kinds';
import { RecordError } from './Records';

type Totals = { gains?: number | undefined; losses?: number | undefined };

/** Why each total cannot be taken; none when both can. */
export function totalsProblems(t: Totals): { gains?: string; losses?: string } {
  const wrong = (v: number | undefined) => (v === undefined ? 'Give an amount, or 0 for none' : v < 0 || !isMoney(v) ? 'Pounds and pence, and not below 0' : undefined);
  const [gains, losses] = [wrong(t.gains), wrong(t.losses)];
  return { ...(gains ? { gains } : {}), ...(losses ? { losses } : {}) };
}

/** What you gave for a year, on its own page: the figures there are still the ones your records come to. */
export function GivenGains({ v, onChange }: { v: CgtResponse; onChange: (d: Draft) => void }) {
  const { gains, losses } = v.given ?? {};
  const said = (x: number | undefined) => (x === undefined ? 'no figure' : <Money value={x} />);
  return (
    <Callout tone="neutral" title={`Your own totals for ${v.taxYear.label}`}>
      <p className="max-w-[75ch]">
        You gave {said(gains)} for its gains and {said(losses)} for its losses, as on its return. Later years go by them when they work out the losses left. The other figures on this page are from your records.
      </p>
      <Button size="sm" className="no-print mt-2" onClick={() => onChange({ kind: 'year_gains', taxYear: v.taxYear.label, ...v.given })}>
        Change or take away
      </Button>
    </Callout>
  );
}

export function YearGainsDialog({ draft, onSaved, onClose }: { draft: YearGainsDraft; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<Totals>({ gains: draft.gains, losses: draft.losses });
  const [errors, setErrors] = useState<ReturnType<typeof totalsProblems>>({});
  const [tries, failed] = useFailedTries(ref);
  const given = draft.gains !== undefined || draft.losses !== undefined;
  const put = (key: string, entry: { value: number } | { clear: true }) => api('/self-assessment/entry', { method: 'PUT', body: { taxYear: draft.taxYear, key, ...entry } });
  const save = useApiMutation(
    async (totals: { gains: number; losses: number } | null) => {
      // One after the other: each is a change to the same return.
      await put('SA108:26', totals ? { value: totals.gains } : { clear: true });
      await put('SA108:27', totals ? { value: totals.losses } : { clear: true });
    },
    {
      onSuccess: () => {
        toast({ tone: 'good', text: 'Saved. The years after it are worked out again.' });
        onSaved();
        onClose();
      },
    },
  );
  const change = (next: Totals) => {
    setForm(next);
    if (Object.keys(errors).length) setErrors({});
    if (save.error) save.reset();
  };
  const submit = () => {
    const found = totalsProblems(form);
    setErrors(found);
    if (Object.keys(found).length) failed();
    else save.mutate({ gains: form.gains!, losses: form.losses! });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Gains and losses of ${draft.taxYear}`}
      description="The whole year’s totals, every sale outside ISAs and pensions in them. They say how much of earlier losses the year used."
      footer={
        <>
          {given && (
            <Button onClick={() => save.mutate(null)} loading={save.isPending}>
              Take them away
            </Button>
          )}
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
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Gains, before losses (£)" hint="SA108 box 26" error={errors.gains}>
            <NumberInput data-autofocus value={form.gains} onValue={(gains) => change({ ...form, gains })} className="sensitive tabular-nums" />
          </Field>
          <Field label="Losses in the year (£)" hint="SA108 box 27" error={errors.losses}>
            <NumberInput value={form.losses} onValue={(losses) => change({ ...form, losses })} className="sensitive tabular-nums" />
          </Field>
        </div>
        <p className="text-xs text-ink-3">Take them from the return you sent, or work them out from your platform’s own report. Give 0 where there were none.</p>
        <FormProblems count={Object.keys(errors).length} tries={tries} />
        <RecordError error={save.error} />
      </form>
    </Dialog>
  );
}
