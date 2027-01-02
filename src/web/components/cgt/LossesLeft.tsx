// How much in losses was left at a tax year's end, typed in where its own sales cannot be worked out here. It is kept as box 47
// of that year's Capital Gains pages, for a year with no forms here too: what later years have to use is that.

import { useId, useRef, useState } from 'react';
import type { CgtResponse } from '../../../shared/api';
import { isMoney } from '../../../shared/money';
import { api, useApiMutation } from '../../lib/api';
import { Button, Callout, Dialog, Field, Money, NumberInput, useToast } from '../ui';
import { FormProblems, useFailedTries } from './form';
import type { Draft, LossesLeftDraft } from './kinds';
import { RecordError } from './Records';

/** Why an amount cannot be taken; none when it can. */
export const leftProblem = (v: number | undefined): string | undefined => (v === undefined ? 'Give an amount, or 0 for none' : v < 0 || !isMoney(v) ? 'Pounds and pence, and not below 0' : undefined);

/** What you said of a year, on its own page. */
export function LossesLeftGiven({ v, onChange }: { v: CgtResponse; onChange: (d: Draft) => void }) {
  const amount = v.lossesLeftGiven ?? 0;
  return (
    <Callout tone="neutral" title={`Losses left at the end of ${v.taxYear.label}`}>
      <p className="max-w-[75ch]">
        You said <Money value={amount} /> was left. Later years go by that, or by your records where those leave less. The other figures on this page are from your records.
      </p>
      <Button size="sm" className="no-print mt-2" onClick={() => onChange({ kind: 'losses_left', taxYear: v.taxYear.label, amount })}>
        Change or take away
      </Button>
    </Callout>
  );
}

export function LossesLeftDialog({ draft, onSaved, onClose }: { draft: LossesLeftDraft; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [amount, setAmount] = useState(draft.amount);
  const [error, setError] = useState<string>();
  const [tries, failed] = useFailedTries(ref);
  const save = useApiMutation((entry: { value: number } | { clear: true }) => api('/self-assessment/entry', { method: 'PUT', body: { taxYear: draft.taxYear, key: 'SA108:47', ...entry } }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Saved. The years after it are worked out again.' });
      onSaved();
      onClose();
    },
  });
  const submit = () => {
    const wrong = leftProblem(amount);
    setError(wrong);
    if (wrong) failed();
    else save.mutate({ value: amount! });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Losses left at the end of ${draft.taxYear}`}
      description="All the capital losses you could still use after that year: from before it, and any of its own."
      footer={
        <>
          {draft.amount !== undefined && (
            <Button onClick={() => save.mutate({ clear: true })} loading={save.isPending}>
              Take it away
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
        <Field label="Losses left (£)" hint="Box 47 of the Capital Gains pages you sent for it, “available to be carried forward”. 0 if there were none." error={error}>
          <NumberInput
            data-autofocus
            value={amount}
            onValue={(next) => {
              setAmount(next);
              setError(undefined);
              if (save.error) save.reset();
            }}
            className="sensitive tabular-nums"
          />
        </Field>
        <p className="text-xs text-ink-3">If you sent no return for it, work it out: the losses you had before it, less what it used. It used its gains less its own losses and its exempt amount, but never less than nothing, nor more than you had. If it lost more than it gained, it used none: add the difference. Only losses HMRC has been told of count.</p>
        <FormProblems count={error ? 1 : 0} tries={tries} />
        <RecordError error={save.error} />
      </form>
    </Dialog>
  );
}
