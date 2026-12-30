// The published exchange rate for one day, typed in where a check asks for it. Settings has one rate for each currency,
// whatever the day: Capital Gains Tax takes each purchase and each sale at the rate for its own (HMRC's CG78310).

import { useId, useRef, useState } from 'react';
import { today } from '../../../shared/dates';
import { api, useApiMutation } from '../../lib/api';
import { Button, Dialog, Field, Input, NumberInput, useToast } from '../ui';
import { FormProblems, useFailedTries } from './form';
import { rateInput, type RateDraft, type RateErrors, type RateForm } from './kinds';
import { RecordError } from './Records';

/** Its fields, apart from the dialog so a test draws them. */
export function RateFields({ form, errors, onChange }: { form: RateForm; errors: RateErrors; onChange: (next: RateForm) => void }) {
  const code = /^[A-Za-z]{3}$/.test(form.currency.trim()) ? form.currency.trim().toUpperCase() : 'the currency';
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Currency" error={errors.currency}>
          <Input {...(form.currency ? {} : { 'data-autofocus': true })} value={form.currency} maxLength={3} autoCapitalize="characters" placeholder="USD" onChange={(e) => onChange({ ...form, currency: e.target.value })} />
        </Field>
        <Field label="Day" error={errors.date}>
          <Input type="date" className="sensitive tabular-nums" value={form.date} max={today()} onChange={(e) => onChange({ ...form, date: e.target.value })} />
        </Field>
      </div>
      <Field label={`Pounds for one unit of ${code}`} hint="The rate published for that day, such as 0.79. Not how many of it a pound bought." error={errors.rate}>
        <NumberInput {...(form.currency ? { 'data-autofocus': true } : {})} value={form.rate} onValue={(rate) => onChange({ ...form, rate })} className="tabular-nums" />
      </Field>
      <Field label="Where it comes from, if you like">
        <Input className="sensitive" value={form.source} maxLength={300} placeholder="Such as HMRC’s rates for that month" onChange={(e) => onChange({ ...form, source: e.target.value })} />
      </Field>
      <p className="text-xs text-ink-3">It is kept as the published rate for that day, and every amount of yours in {code} goes by it: that day’s, days after it with no rate of their own, and — if it is the first dated rate for {code} — earlier days too. To correct one, give it again.</p>
    </div>
  );
}

export function RateDialog({ draft, onSaved, onClose }: { draft: RateDraft; onSaved: () => void; onClose: () => void }) {
  const toast = useToast();
  const id = useId();
  const ref = useRef<HTMLFormElement>(null);
  const [form, setForm] = useState<RateForm>({ currency: draft.currency ?? '', date: draft.date ?? '', source: '' });
  const [errors, setErrors] = useState<RateErrors>({});
  const [tries, failed] = useFailedTries(ref);
  const save = useApiMutation((body: Record<string, unknown>) => api('/exchange-rates', { method: 'POST', body }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Saved. The year is worked out again.' });
      onSaved();
      onClose();
    },
  });
  const submit = () => {
    const result = rateInput(form);
    setErrors('errors' in result ? result.errors : {});
    if ('input' in result) save.mutate(result.input);
    else failed();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Add an exchange rate"
      description="Each purchase and each sale is in pounds at the rate for its own day."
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
        <RateFields
          form={form}
          errors={errors}
          onChange={(next) => {
            setForm(next);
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
