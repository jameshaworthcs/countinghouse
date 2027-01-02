// How much of earlier years' losses a tax year used, typed in where its own sales cannot be worked out here. It is kept as box 45
// of that year's Capital Gains pages, for a year with no forms here too: what later years have left follows from it.

import { useId, useRef, useState } from 'react';
import type { CgtResponse } from '../../../shared/api';
import { isMoney } from '../../../shared/money';
import { api, useApiMutation } from '../../lib/api';
import { Button, Callout, Dialog, Field, Money, NumberInput, useToast } from '../ui';
import { FormProblems, useFailedTries } from './form';
import type { Draft, LossesUsedDraft } from './kinds';
import { RecordError } from './Records';

/** Why an amount cannot be taken; none when it can. */
export const usedProblem = (v: number | undefined): string | undefined => (v === undefined ? 'Give an amount, or 0 for none' : v < 0 || !isMoney(v) ? 'Pounds and pence, and not below 0' : undefined);

/** What you said of a year, on its own page. */
export function LossesUsedGiven({ v, onChange }: { v: CgtResponse; onChange: (d: Draft) => void }) {
  const amount = v.lossesUsedGiven ?? 0;
  return (
    <Callout tone="neutral" title={`What ${v.taxYear.label} used of earlier losses`}>
      <p className="max-w-[75ch]">
        You said it used <Money value={amount} />. Later years go by that when they work out the losses left. If it made a loss itself, add that as a loss of {v.taxYear.label} too. The other figures on this page are from your records.
      </p>
      <Button size="sm" className="no-print mt-2" onClick={() => onChange({ kind: 'losses_used', taxYear: v.taxYear.label, amount })}>
        Change or take away
      </Button>
    </Callout>
  );
}

export function LossesUsedDialog({ draft, onSaved, onClose }: { draft: LossesUsedDraft; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [amount, setAmount] = useState(draft.amount);
  const [error, setError] = useState<string>();
  const [tries, failed] = useFailedTries(ref);
  const save = useApiMutation((entry: { value: number } | { clear: true }) => api('/self-assessment/entry', { method: 'PUT', body: { taxYear: draft.taxYear, key: 'SA108:45', ...entry } }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Saved. The years after it are worked out again.' });
      onSaved();
      onClose();
    },
  });
  const submit = () => {
    const wrong = usedProblem(amount);
    setError(wrong);
    if (wrong) failed();
    else save.mutate({ value: amount! });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Earlier losses used in ${draft.taxYear}`}
      description="How much of the losses from before that year came off its gains, of every kind."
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
        <Field label="Earlier losses used (£)" hint="Box 45 of the Capital Gains pages you sent for it. 0 if it used none." error={error}>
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
        <p className="text-xs text-ink-3">If you sent no return for it, work it out: the year’s gains, less its own losses, less its exempt amount. That is what it used, up to the losses you had. If it made a loss itself, give 0 here and add that as a loss of the year.</p>
        <FormProblems count={error ? 1 : 0} tries={tries} />
        <RecordError error={save.error} />
      </form>
    </Dialog>
  );
}
