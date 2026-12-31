import { useId, useState } from 'react';
import { ACCOUNT_TYPE_META, ACCOUNT_TYPE_ORDER } from '../../shared/accounts';
import { today } from '../../shared/dates';
import { INSTITUTION_CATALOG } from '../../shared/institutions';
import type { CompanyAccountsGroup, CompanyView } from '../../shared/api';
import { describeIncrease, INCREASE_PRESETS, increaseCode } from '../../shared/pension-increases';
import type { Account, AccountType, PensionIncrease } from '../../shared/schema';
import { api, useApi, useApiMutation } from '../lib/api';
import { amountError, amountOf, balanceAmountsOf, increaseDraft, increaseErrors, increaseOf, NOT_A_PAYABLE_AGE, payableAgeOf, type IncreaseDraft } from '../lib/amount-forms';
import { useAppData } from '../lib/data';
import { percentOf } from '../lib/percent';
import { AmountInput, Button, Callout, Checkbox, Dialog, DialogForm, Field, Input, Select, Textarea, useToast } from './ui';

type Ownership = 'sole' | 'half' | 'custom';
const ownershipOf = (share: number | undefined): Ownership => (share === undefined || share === 1 ? 'sole' : share === 0.5 ? 'half' : 'custom');
/** Your share as the account keeps it, 0 to 1: undefined while a custom one is not a percentage from 1 to 100. */
export function shareFrom(ownership: Ownership, percent: string): number | undefined {
  if (ownership !== 'custom') return ownership === 'half' ? 0.5 : 1;
  const n = percentOf(percent);
  return typeof n === 'number' && n >= 1 && n <= 100 ? Math.round(n * 100) / 10_000 : undefined;
}

/**
 * What saving an account sends for its provider, pension (tax relief, the age it is paid from, how it rises) and notes. One you clear is sent as
 * null, which takes it away; `shown` is the provider's name the form opened with, so one it could not name
 * is left alone. A pension keeps the employer it is matched to.
 */
export function detailsBody(account: Account | undefined, form: { institutionId?: string | undefined; institution: string; shown: string; pension: boolean; method: string; payableAge?: number | undefined; revaluation?: PensionIncrease | undefined; increases?: PensionIncrease | undefined; notes: string }): Record<string, unknown> {
  const { method: _method, payableAge: _age, revaluation: _before, increases: _after, ...rest } = account?.pension ?? {};
  const pension = {
    ...rest,
    ...(form.method ? { method: form.method } : {}),
    ...(form.payableAge !== undefined ? { payableAge: form.payableAge } : {}),
    ...(form.revaluation ? { revaluation: form.revaluation } : {}),
    ...(form.increases ? { increases: form.increases } : {}),
  };
  const provider = form.institution.trim();
  const notes = form.notes.trim();
  return {
    ...(form.institutionId ? { institutionId: form.institutionId } : provider ? { institutionName: provider } : account?.institutionId && form.shown ? { institutionId: null } : {}),
    ...(!form.pension ? {} : Object.keys(pension).length ? { pension } : account?.pension ? { pension: null } : {}),
    ...(notes ? { notes } : account?.notes ? { notes: null } : {}),
  };
}

/** How much of an account is yours: all of it, half, or another share. Only ever for an account of yours, never a company's. */
export function OwnershipField({ ownership, percent, onOwnership, onPercent }: { ownership: Ownership; percent: string; onOwnership: (o: Ownership) => void; onPercent: (p: string) => void }) {
  const bad = ownership === 'custom' && percent.trim() !== '' && shareFrom(ownership, percent) === undefined;
  return (
    <>
      <Field label="Your share" hint={ownership === 'sole' ? undefined : 'Your estate, spending and tax count your share. Its balance and payments stay the whole account’s, as its statements give them.'} className={ownership === 'custom' ? undefined : 'sm:col-span-2'}>
        <Select value={ownership} onChange={(e) => onOwnership(e.target.value as Ownership)}>
          <option value="sole">100% (sole)</option>
          <option value="half">50% (joint)</option>
          <option value="custom">Another share (joint)</option>
        </Select>
      </Field>
      {ownership === 'custom' && (
        <Field label="Your share, per cent" error={bad ? 'A percentage from 1 to 100, such as 25 or 33.33.' : undefined}>
          <Input inputMode="decimal" className="sensitive tabular-nums" value={percent} aria-invalid={bad ? true : undefined} onChange={(e) => onPercent(e.target.value)} placeholder="e.g. 25" />
        </Field>
      )}
    </>
  );
}

/** How a final-salary pension rises, before or after it is paid: a usual rule, or one with its own rates. */
export function IncreaseField({ label, hint, draft, onDraft }: { label: string; hint: string; draft: IncreaseDraft; onDraft: (d: IncreaseDraft) => void }) {
  const errors = increaseErrors(draft);
  const box = (key: 'rate' | 'cap' | 'floor', name: string, placeholder: string, hint?: string) => (
    <Field label={`${label}: ${name}`} hint={hint} error={errors[key]} className={key === 'rate' ? 'sm:col-span-2' : undefined}>
      <Input inputMode="decimal" className="sensitive tabular-nums" value={draft[key]} aria-invalid={errors[key] ? true : undefined} onChange={(e) => onDraft({ ...draft, [key]: e.target.value })} placeholder={placeholder} />
    </Field>
  );
  return (
    <>
      <Field label={label} hint={hint} className="sm:col-span-2">
        <Select className="sensitive tabular-nums" value={draft.choice} onChange={(e) => onDraft({ ...draft, choice: e.target.value })}>
          <option value="">Not sure (taken to match inflation)</option>
          {INCREASE_PRESETS.map((p) => (
            <option key={increaseCode(p)} value={increaseCode(p)}>
              {describeIncrease(p)}
            </option>
          ))}
          <option value="fixed">Another fixed rate</option>
          <option value="capped">CPI with another cap</option>
        </Select>
      </Field>
      {draft.choice === 'fixed' && box('rate', 'per cent a year', 'e.g. 3')}
      {draft.choice === 'capped' && box('cap', 'most, per cent', 'e.g. 3')}
      {draft.choice === 'capped' && box('floor', 'least, per cent', 'optional', 'Usually 0. Empty, it falls when prices do')}
    </>
  );
}

export function AccountTypeSelect({ value, onChange }: { value: AccountType; onChange: (t: AccountType) => void }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value as AccountType)}>
      {ACCOUNT_TYPE_ORDER.map((t) => (
        <option key={t} value={t}>
          {ACCOUNT_TYPE_META[t].label}
        </option>
      ))}
    </Select>
  );
}

/**
 * `institutionName`: the provider's name as the account's summary gives it, for an account at a
 * provider only a company's accounts are at (it is not among yours).
 */
export function AccountDialog({ open, onOpenChange, account, institutionName }: { open: boolean; onOpenChange: (o: boolean) => void; account?: Account; institutionName?: string | undefined }) {
  const form = useId();
  const { data, allInstitutions } = useAppData();
  const toast = useToast();
  const companies = useApi<CompanyView[]>(['companies'], '/companies');
  const companyAccounts = useApi<CompanyAccountsGroup[]>(['company-accounts'], '/company-accounts');
  const [name, setName] = useState(account?.name ?? '');
  const [type, setType] = useState<AccountType>(account?.type ?? 'current');
  const [shownInstitution] = useState(account?.institutionId ? (allInstitutions.find((i) => i.id === account.institutionId)?.name ?? institutionName ?? INSTITUTION_CATALOG.find((i) => i.id === account.institutionId)?.name ?? '') : '');
  const [institution, setInstitution] = useState(shownInstitution);
  // Whose it is: yours (""), or a company's (docs/DATA_FORMAT.md, accounts.json).
  const [companyId, setCompanyId] = useState(account?.companyId ?? '');
  const [ownership, setOwnership] = useState<Ownership>(() => ownershipOf(account?.ownershipShare));
  const [percent, setPercent] = useState(ownershipOf(account?.ownershipShare) === 'custom' ? String(Math.round(account!.ownershipShare! * 10_000) / 100) : '');
  const [last4, setLast4] = useState(account?.last4 ?? '');
  const [currency, setCurrency] = useState(account?.currency ?? 'GBP');
  const [aliases, setAliases] = useState((account?.aliases ?? []).join(', '));
  const [spaces, setSpaces] = useState((account?.spaces ?? []).join(', '));
  const [include, setInclude] = useState(account?.includeInNetWorth ?? true);
  const [flexible, setFlexible] = useState(account?.flexibleIsa ?? false);
  const [pensionMethod, setPensionMethod] = useState(account?.pension?.method ?? '');
  const [payableFrom, setPayableFrom] = useState(String(account?.pension?.payableAge ?? ''));
  const [before, setBefore] = useState(() => increaseDraft(account?.pension?.revaluation));
  const [after, setAfter] = useState(() => increaseDraft(account?.pension?.increases));
  const [notes, setNotes] = useState(account?.notes ?? '');
  const [openedOn, setOpenedOn] = useState(account?.openedOn ?? '');
  const [closedOn, setClosedOn] = useState(account?.closedOn ?? '');
  const [continuesFrom, setContinuesFrom] = useState(account?.continues?.accountId ?? '');
  const [continuesOn, setContinuesOn] = useState(account?.continues?.from ?? '');
  const [balance, setBalance] = useState('');
  const [balanceDate, setBalanceDate] = useState(today());
  const meta = ACCOUNT_TYPE_META[type];
  // Only a final-salary pension has these: another kind of account takes away what was there.
  const payableAge = type === 'db_pension' ? payableAgeOf(payableFrom) : undefined;
  const [revaluation, increases] = type === 'db_pension' ? [increaseOf(before), increaseOf(after)] : [undefined, undefined];
  // A company's money is never in your estate: the box is unticked and cannot be ticked.
  const counts = include && !companyId;
  // A company's account is none of yours, so it takes no share; nor does a director's loan, which is owed to you alone.
  const shares = !companyId && !meta.derived;
  const share = shares ? shareFrom(ownership, percent) : 1;
  // It carries on only from an account on its own side: yours, or the same company's.
  const beside = companyId ? (companyAccounts.data?.find((g) => g.company.id === companyId)?.accounts ?? []) : data.accounts;
  const save = useApiMutation(
    () => {
      const inst = INSTITUTION_CATALOG.find((i) => i.name.toLowerCase() === institution.trim().toLowerCase()) ?? allInstitutions.find((i) => i.name.toLowerCase() === institution.trim().toLowerCase());
      const body: Record<string, unknown> = {
        name: name.trim(),
        type,
        currency: currency.trim().toUpperCase() || 'GBP',
        includeInNetWorth: counts,
        ...(companyId ? { companyId } : account?.companyId ? { companyId: null } : {}),
        // All of it is said by leaving the share out: on an account that had one, taking it away.
        ...(share !== undefined && share !== 1 ? { ownershipShare: share } : account?.ownershipShare !== undefined ? { ownershipShare: null } : {}),
        aliases: aliases
          .split(',')
          .map((a) => a.trim())
          .filter(Boolean),
        ...(meta.balanceMode === 'ledger' ? { spaces: [...new Set(spaces.split(',').map((x) => x.trim()).filter(Boolean))] } : {}),
        ...detailsBody(account, { institutionId: inst?.id, institution, shown: shownInstitution, pension: Boolean(meta.pension), method: pensionMethod, payableAge: payableAge ?? undefined, revaluation: revaluation ?? undefined, increases: increases ?? undefined, notes }),
        ...(last4.trim() ? { last4: last4.trim() } : account ? { last4: null } : {}),
        ...(meta.isa && type !== 'lisa' ? { flexibleIsa: flexible } : {}),
        // Dates you clear are cleared; a closing date closes the account, and clearing it reopens it.
        ...(account ? { openedOn: openedOn || null, closedOn: closedOn || null } : openedOn ? { openedOn } : {}),
        // The account it carries on from (a product change under one number), or none.
        ...(account ? { continues: continuesFrom && continuesOn ? { accountId: continuesFrom, from: continuesOn } : null } : {}),
      };
      if (!account && balance.trim()) {
        body.balance = amountOf(balance, { signed: true });
        body.balanceDate = balanceDate;
      }
      return account ? api(`/accounts/${account.id}`, { method: 'PATCH', body }) : api('/accounts', { body });
    },
    {
      onSuccess: () => {
        toast({ tone: 'good', text: account ? 'Account updated' : 'Account added' });
        onOpenChange(false);
      },
    },
  );
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={account ? `Edit ${account.name}` : 'Add an account'}
      description={account ? undefined : 'Most accounts are created automatically by imports. Add one here for things like property, a pension forecast or cash.'}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} disabled={!name.trim() || share === undefined || payableAge === null || revaluation === null || increases === null || (!account && !!amountError(balance, { signed: true }))} type="submit" form={form}>
            {account ? 'Save' : 'Add account'}
          </Button>
        </>
      }
    >
      <DialogForm id={form} onSave={() => save.mutate(undefined)} className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" className="sm:col-span-2">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Vanguard Stocks & Shares ISA" autoFocus />
        </Field>
        <Field label="Type" hint={<span data-public="true">{meta.description}</span>} className="sm:col-span-2">
          <AccountTypeSelect value={type} onChange={setType} />
        </Field>
        <Field label="Provider">
          <Input value={institution} onChange={(e) => setInstitution(e.target.value)} list="institution-list" placeholder="e.g. Monzo" />
          <datalist id="institution-list">
            {[...new Set([...allInstitutions.map((i) => i.name), ...INSTITUTION_CATALOG.map((i) => i.name)])].map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
        </Field>
        <Field label="Last 4 digits" hint="Used to match statements to this account">
          <Input className="sensitive" value={last4} onChange={(e) => setLast4(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" />
        </Field>
        <Field label="Currency">
          <Input value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase().slice(0, 3))} />
        </Field>
        <Field label="Also appears as" hint="Names in payment descriptions, comma separated (links transfers)">
          <Input value={aliases} onChange={(e) => setAliases(e.target.value)} placeholder="e.g. J SMITH SAVER" />
        </Field>
        {meta.balanceMode === 'ledger' && (
          <Field label="Spaces in its balance" hint="Spaces or pots its statements count in the balance, comma separated: moves to and from them are left out of imports">
            <Input value={spaces} onChange={(e) => setSpaces(e.target.value)} placeholder="e.g. Holiday, Rainy day" />
          </Field>
        )}
        <Field label="Opened on" hint="Its data need not go back further than this">
          <Input type="date" value={openedOn} max={closedOn || today()} onChange={(e) => setOpenedOn(e.target.value)} />
        </Field>
        {account && (
          <Field label="Closed on" hint={closedOn ? 'The last day it counts in your estate value' : 'Empty while it is open'}>
            <Input type="date" value={closedOn} min={openedOn || undefined} max={today()} onChange={(e) => setClosedOn(e.target.value)} />
          </Field>
        )}
        {account && (
          <>
            <Field label="Carries on from" hint="Another account it continues under the same number, as a fixed rate that matures into easy access: a statement that runs across the day is split between them">
              <Select value={continuesFrom} onChange={(e) => setContinuesFrom(e.target.value)}>
                <option value="">None</option>
                {beside
                  .filter((a) => a.id !== account.id)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                      {a.status === 'closed' ? ' (closed)' : ''}
                    </option>
                  ))}
              </Select>
            </Field>
            {continuesFrom && (
              <Field label="From" hint="The first day this account holds the money">
                <Input type="date" value={continuesOn} max={today()} onChange={(e) => setContinuesOn(e.target.value)} />
              </Field>
            )}
          </>
        )}
        {meta.pension && type !== 'state_pension' && type !== 'db_pension' && (
          <Field label="How tax relief is given" className="sm:col-span-2">
            <Select value={pensionMethod} onChange={(e) => setPensionMethod(e.target.value)}>
              <option value="">Not sure</option>
              <option value="relief_at_source">Relief at source (SIPPs, most personal pensions)</option>
              <option value="net_pay">Net pay (taken from pay before tax)</option>
              <option value="salary_sacrifice">Salary sacrifice</option>
            </Select>
          </Field>
        )}
        {type === 'db_pension' && (
          <>
            <Field label="Paid from age" hint="Your scheme’s normal pension age, on its statement. Planning starts it then; empty, at your retirement age" error={payableAge === null ? NOT_A_PAYABLE_AGE : undefined} className="sm:col-span-2">
              <Input inputMode="numeric" className="sensitive tabular-nums" value={payableFrom} aria-invalid={payableAge === null ? true : undefined} onChange={(e) => setPayableFrom(e.target.value)} placeholder="e.g. 65" />
            </Field>
            <IncreaseField label="Rises until it is paid" hint="Your scheme’s revaluation while you wait for it. Often CPI up to a cap" draft={before} onDraft={setBefore} />
            <IncreaseField label="Rises once it is paid" hint="Your scheme’s yearly increases to a pension in payment, in its booklet or on its statement" draft={after} onDraft={setAfter} />
          </>
        )}
        {!account && (
          <>
            <Field label={meta.balanceMode === 'market' ? 'Current value' : 'Current balance'} hint={meta.liability ? 'Amounts owed are negative, e.g. -1200' : undefined} error={amountError(balance, { signed: true })}>
              <AmountInput signed value={balance} onText={setBalance} placeholder="optional" />
            </Field>
            <Field label="As of">
              <Input type="date" value={balanceDate} onChange={(e) => setBalanceDate(e.target.value)} />
            </Field>
          </>
        )}
        <Field label="Notes" className="sm:col-span-2">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
        </Field>
        {meta.derived && !companyId ? (
          <p className="text-[13px] text-ink-3 sm:col-span-2">A director’s loan is yours: what a company owes you. Its movements are the payments you mark as paid for or lent to the company; link it from the company (its shares account’s page), or add it there in one step.</p>
        ) : (companies.data?.length ?? 0) > 0 || companyId ? (
          <Field label="Whose it is" hint={companyId ? 'A company’s own account: its money is the company’s, so it is never in your estate, your spending or any other figure of yours' : 'An account of a company you run (its bank account, its card) belongs to the company'} className="sm:col-span-2">
            <Select
              value={companyId}
              onChange={(e) => {
                setCompanyId(e.target.value);
                // Back to you: counted in your estate as its kind usually is.
                if (!e.target.value) setInclude(ACCOUNT_TYPE_META[type].defaultInNetWorth);
                if (e.target.value !== (account?.companyId ?? '')) setContinuesFrom('');
              }}
            >
              <option value="">Yours</option>
              {(companies.data ?? []).map((c) => (
                <option key={c.company.id} value={c.company.id} disabled={c.company.accountId === account?.id}>
                  {c.company.name}
                </option>
              ))}
              {companyId && !companies.data?.some((c) => c.company.id === companyId) && <option value={companyId}>{companyId}</option>}
            </Select>
          </Field>
        ) : null}
        {shares && <OwnershipField ownership={ownership} percent={percent} onOwnership={setOwnership} onPercent={setPercent} />}
        <div className="flex flex-col gap-2 sm:col-span-2">
          <Checkbox checked={counts} disabled={Boolean(companyId)} onChange={setInclude} label={companyId ? 'Include in estate value (never, for a company’s account)' : 'Include in estate value'} />
          {meta.isa && type !== 'lisa' && <Checkbox checked={flexible} onChange={setFlexible} label="Flexible ISA (withdrawals can be replaced in the same tax year)" />}
        </div>
        {save.error && <Callout tone="bad" className="sm:col-span-2">{save.error.message}</Callout>}
      </DialogForm>
    </Dialog>
  );
}

export function BalanceDialog({ open, onOpenChange, account }: { open: boolean; onOpenChange: (o: boolean) => void; account: Account }) {
  const form = useId();
  const toast = useToast();
  const meta = ACCOUNT_TYPE_META[account.type];
  const [date, setDate] = useState(today());
  const [balance, setBalance] = useState('');
  const [contributions, setContributions] = useState('');
  const [annualIncome, setAnnualIncome] = useState('');
  const [note, setNote] = useState('');
  const [approximate, setApproximate] = useState(false);
  const amounts = balanceAmountsOf({ balance, contributions, annualIncome });
  const save = useApiMutation(
    () =>
      api(`/accounts/${account.id}/balances`, {
        body: {
          date,
          ...amounts,
          ...(note ? { note } : {}),
          ...(approximate ? { approximate: true } : {}),
        },
      }),
    {
      onSuccess: () => {
        toast({ tone: 'good', text: 'Balance recorded' });
        onOpenChange(false);
      },
    },
  );
  const forecast = account.type === 'state_pension' || account.type === 'db_pension';
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Record ${meta.balanceMode === 'market' ? 'a value' : 'a balance'}`}
      description={account.name}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} disabled={!amounts} type="submit" form={form}>
            Save
          </Button>
        </>
      }
    >
      <DialogForm id={form} onSave={() => save.mutate(undefined)} className="grid gap-3 sm:grid-cols-2">
        <Field label="Date">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label={forecast ? 'Transfer value (optional)' : meta.balanceMode === 'market' ? 'Value' : 'Balance'} hint={meta.liability ? 'Owed amounts are negative' : undefined} error={amountError(balance, { signed: true })}>
          <AmountInput signed value={balance} onText={setBalance} autoFocus />
        </Field>
        {meta.balanceMode === 'market' && !forecast && (
          <Field label="Total paid in (optional)" error={amountError(contributions)}>
            <AmountInput value={contributions} onText={setContributions} />
          </Field>
        )}
        {forecast && (
          <Field label="Forecast income per year" error={amountError(annualIncome)}>
            <AmountInput value={annualIncome} onText={setAnnualIncome} />
          </Field>
        )}
        <Field label="Note" className="sm:col-span-2">
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <div className="sm:col-span-2">
          <Checkbox checked={approximate} onChange={setApproximate} label="A rough figure: use it only until statements or screenshots bring real data past this date" />
        </div>
        {save.error && <Callout tone="bad" className="sm:col-span-2">{save.error.message}</Callout>}
      </DialogForm>
    </Dialog>
  );
}
