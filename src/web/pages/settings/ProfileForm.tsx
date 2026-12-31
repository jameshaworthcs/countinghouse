import { useState } from 'react';
import { Link } from 'react-router';
import type { AllowancesResponse } from '../../../shared/api';
import { today } from '../../../shared/dates';
import type { Profile } from '../../../shared/schema';
import { taxYearOf, taxYearParams } from '../../../shared/uk';
import { Callout, Card, failedToLoad, Field, Input, LoadState, NumberInput, Select, StaleNote, useToast } from '../../components/ui';
import { api, useApi, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { bandLabel, money } from '../../lib/format';
import { PublicFigure } from '../../components/Private';
import { sameSettings, SaveBar } from './SaveBar';

/** The tax band is computed, not set: show this year's and where it comes from. */
function TaxBandLine() {
  const q = useApi<AllowancesResponse>(['allowances', 'current'], '/allowances');
  const t = q.data?.taxBand;
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-2 text-sm text-ink">
      {t ? (
        <>
          {bandLabel(t)}
          <Link to="/tax" className="text-[13px] text-accent hover:underline">
            See calculation
          </Link>
          <StaleNote query={q} />
        </>
      ) : failedToLoad(q) ? (
        <LoadState query={q} what="your tax band" compact />
      ) : (
        <span className="text-ink-3">…</span>
      )}
    </div>
  );
}

/** The day a pension was first flexibly accessed: from then the money purchase annual allowance caps what may be paid in. */
export function FlexiblyAccessedField({ value, onChange }: { value: string | undefined; onChange: (v: string | undefined) => void }) {
  const mpaa = taxYearParams(taxYearOf(today())).moneyPurchaseAnnualAllowance;
  return (
    <Field
      label="Pension flexibly accessed on (optional)"
      className="sm:col-span-2"
      hint={
        <>
          Enter the date of your first drawdown income or partly taxable lump sum. Leave blank for tax-free cash alone or no withdrawals. From that date the Money Purchase Annual Allowance limits contributions to <PublicFigure className="tabular-nums">{money(mpaa, { decimals: 0 })}</PublicFigure> per tax year, with no carry forward.
        </>
      }
    >
      <Input type="date" value={value ?? ''} max={today()} onChange={(e) => onChange(e.target.value || undefined)} className="sensitive sm:w-56" />
    </Field>
  );
}

export function ProfileForm() {
  const { data } = useAppData();
  const toast = useToast();
  const [p, setP] = useState<Profile>(data.profile);
  const save = useApiMutation(() => api('/profile', { method: 'PUT', body: p as unknown as Record<string, unknown> }), { onSuccess: () => toast({ tone: 'good', text: 'Profile saved' }) });
  const set = (patch: Partial<Profile>) => setP({ ...p, ...patch });
  return (
    <Card title="About you" description="Your details determine ISA and pension age limits and your savings allowance.">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name">
          <Input className="sensitive" value={p.name ?? ''} onChange={(e) => set({ name: e.target.value || undefined })} />
        </Field>
        <Field label="Date of birth">
          <Input className="sensitive" type="date" value={p.dateOfBirth ?? ''} onChange={(e) => set({ dateOfBirth: e.target.value || undefined })} />
        </Field>
        <Field label="Income tax band" hint="Worked out from your P60, salary, interest and dividends">
          <TaxBandLine />
        </Field>
        <Field label="Where you pay tax">
          <Select value={p.taxRegion} onChange={(e) => set({ taxRegion: e.target.value as Profile['taxRegion'] })}>
            <option value="england">England</option>
            <option value="wales">Wales</option>
            <option value="scotland">Scotland</option>
            <option value="northern-ireland">Northern Ireland</option>
          </Select>
        </Field>
        <Field label="Gross salary (optional)" hint="A year, before pension contributions. Estimates your tax band until your P60 is imported, and warns of the pension taper">
          <NumberInput value={p.grossSalary} onValue={(v) => set({ grossSalary: v })} />
        </Field>
        <Field label="Retirement age">
          <Input type="number" min={50} max={80} value={p.retirementAge} onChange={(e) => set({ retirementAge: Number(e.target.value) || 67 })} />
        </Field>
        <FlexiblyAccessedField value={p.pensionFlexiblyAccessedOn} onChange={(pensionFlexiblyAccessedOn) => set({ pensionFlexiblyAccessedOn })} />
        <div className="text-[13px] text-ink-3 sm:col-span-2">
          Review or override returns, inflation, charges, interest and withdrawal rates in <Link to="/assumptions" className="text-accent underline underline-offset-2">Assumptions &amp; research</Link>.
        </div>
      </div>
      {save.error && <Callout tone="bad" className="mt-3">{save.error.message}</Callout>}
      <div className="mt-4">
        <SaveBar dirty={!sameSettings(p, data.profile)} saving={save.isPending} label="Save profile" onSave={() => save.mutate(undefined)} onUndo={() => setP(data.profile)} />
      </div>
    </Card>
  );
}
