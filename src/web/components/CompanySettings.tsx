// A company's Settings tab: its dates, registrations, Corporation Tax answers, depreciation policies and
// lock, as its certificates and Companies House show them, and the filings recorded. The deadlines and
// every other tab are worked out from these. How it accounts for VAT is on the VAT tab.

import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CompanyBooksResponse } from '../../shared/api';
import { VAT_SCHEME_LABELS, VAT_STAGGER_LABELS, formatMonthDay, vatSchemeOn } from '../../shared/company-books';
import { ASSOCIATED_TEST, CIHC_TEST } from '../../shared/corporation-tax';
import { formatDate, formatSpan, today } from '../../shared/dates';
import { ASSET_REGISTER_CLASSES, FIXED_ASSET_CLASS_META } from '../../shared/ledger';
import type { CompanyBooks, CompanyBooksSetup } from '../../shared/schema';
import { financialYearOf, VAT_STAGGERS, type VatStagger } from '../../shared/uk';
import { api } from '../lib/api';
import { plainRefusal } from '../lib/errors';
import { useFiledVatSave } from '../lib/filed-vat';
import { refocus, useFocusAfter } from '../lib/focus';
import { FilingsCard } from './CompanyFilings';
import { FiledVatQuestion } from './CompanyVatScheme';
import { PrivateText } from './Private';
import { Button, Callout, Card, Checkbox, Field, Input, NumberFields, NumberInput, Select, useToast } from './ui';

// ─── Settings: the books ─────────────────────────────────────────────────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Period rows you can add and take away. */
function PeriodsField({ label, hint, value, onChange }: { label: string; hint: ReactNode; value: { start: string; end: string }[]; onChange: (v: { start: string; end: string }[]) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12.5px] font-medium text-ink-2">{label}</span>
      {value.map((p, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <Input type="date" aria-label={`${label}: first day`} value={p.start} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))} className="w-40" />
          <span className="text-ink-3">to</span>
          <Input type="date" aria-label={`${label}: last day`} value={p.end} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))} className="w-40" />
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label="Take it away" onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div>
        <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => onChange([...value, { start: '', end: '' }])}>
          Add a period
        </Button>
      </div>
      <span className="text-[12px] text-ink-3">{hint}</span>
    </div>
  );
}

type Policy = NonNullable<CompanyBooksSetup['policies']>[number];

/** Its depreciation policies: a life in months for each class of asset whose own coding gives none, from a day when it changed. */
function PoliciesField({ value, onChange, convention, onConvention }: { value: Policy[]; onChange: (v: Policy[]) => void; convention: CompanyBooksSetup['depreciationMonths']; onConvention: (v: CompanyBooksSetup['depreciationMonths']) => void }) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-line pt-4">
      <span className="text-[12.5px] font-medium text-ink-2">Depreciation policies</span>
      {value.map((p, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <Select aria-label="Class of asset" value={p.class} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, class: e.target.value as Policy['class'] } : x)))} className="w-56">
            {ASSET_REGISTER_CLASSES.map((c) => (
              <option key={c} value={c}>
                {FIXED_ASSET_CLASS_META[c].name}
              </option>
            ))}
          </Select>
          <NumberInput aria-label="Life in months" value={p.months || undefined} onValue={(v) => onChange(value.map((x, j) => (j === i ? { ...x, months: v === undefined ? 0 : Math.max(0, Math.round(v)) } : x)))} className="w-24 tabular" />
          <span className="text-[12.5px] text-ink-3">months, from</span>
          <Input type="date" aria-label="From (empty: from the start)" value={p.effectiveFrom ?? ''} onChange={(e) => onChange(value.map((x, j) => (j === i ? { class: x.class, months: x.months, ...(e.target.value ? { effectiveFrom: e.target.value } : {}) } : x)))} className="w-40" />
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label="Take it away" onClick={() => onChange(value.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div>
        <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => onChange([...value, { class: ASSET_REGISTER_CLASSES.find((c) => !value.some((p) => p.class === c)) ?? 'computer', months: 0 }])}>
          Add a policy
        </Button>
      </div>
      <span className="text-[12px] text-ink-3">
        The life a fixed asset is written down over, straight line by whole months, when its own coding gives none: give the life the company decides on. A later row for the same class, from a day, is a change in estimate (FRS 105 para 12.18): from then, what is left of each asset’s cost is written down over what is left of the new life, and earlier periods are left as they were. With no policy and no life of its own, the books ask for one.
      </span>
      <Field label="Months counted" className="mt-2 sm:max-w-xl">
        <Select value={convention ?? 'acquisition'} onChange={(e) => onConvention(e.target.value as CompanyBooksSetup['depreciationMonths'])}>
          <option value="acquisition">A full month when bought, none when it leaves (usual)</option>
          <option value="both">A full month when bought and when it leaves</option>
        </Select>
      </Field>
    </div>
  );
}

type Draft = Omit<CompanyBooksSetup, 'tradeStartedOn' | 'withinChargeFrom'> & { within: 'assumed' | 'on' | 'dormant'; withinOn: string; tradeOn: string; hasVat: boolean; hasPaye: boolean };

function draftOf(books: CompanyBooks | null): Draft {
  const vat = books?.vat ?? { registeredFrom: '', scheme: 'cash' as const, schedule: [{ from: '', stagger: 'quarterly-1' }] };
  return {
    incorporatedOn: books?.incorporatedOn ?? '',
    ...(books?.accountingReferenceDate ? { accountingReferenceDate: books.accountingReferenceDate } : {}),
    periods: books?.periods ?? [],
    ctPeriods: books?.ctPeriods ?? [],
    vat,
    paye: books?.paye ?? { from: '' },
    ...(books?.confirmationStatement ? { confirmationStatement: books.confirmationStatement } : {}),
    ...(books?.deadlinesFrom ? { deadlinesFrom: books.deadlinesFrom } : {}),
    ...(books?.ledgerFrom ? { ledgerFrom: books.ledgerFrom } : {}),
    policies: books?.policies ?? [],
    ...(books?.depreciationMonths ? { depreciationMonths: books.depreciationMonths } : {}),
    ...(books?.lockedThrough ? { lockedThrough: books.lockedThrough } : {}),
    associatedCompanies: books?.associatedCompanies ?? [],
    aiaAllocated: books?.aiaAllocated ?? [],
    ...(books?.closeInvestmentHolding !== undefined ? { closeInvestmentHolding: books.closeInvestmentHolding } : {}),
    ...(books?.taxBroughtForward ? { taxBroughtForward: books.taxBroughtForward } : {}),
    ...(books?.loanRelationshipBasis ? { loanRelationshipBasis: books.loanRelationshipBasis } : {}),
    within: books?.withinChargeFrom === null ? 'dormant' : books?.withinChargeFrom ? 'on' : 'assumed',
    withinOn: books?.withinChargeFrom ?? '',
    tradeOn: books?.tradeStartedOn ?? '',
    hasVat: Boolean(books?.vat),
    hasPaye: Boolean(books?.paye),
  };
}

/** The books as the API takes them, from the form. */
function setupOf(d: Draft): CompanyBooksSetup {
  const vat = d.vat!;
  return {
    incorporatedOn: d.incorporatedOn,
    ...(d.accountingReferenceDate ? { accountingReferenceDate: d.accountingReferenceDate } : {}),
    periods: d.periods,
    ctPeriods: d.ctPeriods,
    ...(d.hasVat ? { vat: { registeredFrom: vat.registeredFrom, scheme: 'cash' as const, schedule: vat.schedule, ...(vat.firstPeriodEnd ? { firstPeriodEnd: vat.firstPeriodEnd } : {}), ...(vat.deregisteredOn ? { deregisteredOn: vat.deregisteredOn } : {}) } } : {}),
    ...(d.hasPaye && d.paye ? { paye: { from: d.paye.from, ...(d.paye.closedOn ? { closedOn: d.paye.closedOn } : {}) } } : {}),
    ...(d.confirmationStatement?.nextMadeUpTo ? { confirmationStatement: d.confirmationStatement } : {}),
    ...(d.deadlinesFrom ? { deadlinesFrom: d.deadlinesFrom } : {}),
    ...(d.ledgerFrom ? { ledgerFrom: d.ledgerFrom } : {}),
    ...(d.policies?.length ? { policies: d.policies.map((p) => ({ class: p.class, months: p.months, ...(p.effectiveFrom ? { effectiveFrom: p.effectiveFrom } : {}) })) } : {}),
    ...(d.depreciationMonths ? { depreciationMonths: d.depreciationMonths } : {}),
    ...(d.lockedThrough ? { lockedThrough: d.lockedThrough } : {}),
    ...(d.associatedCompanies?.length ? { associatedCompanies: d.associatedCompanies.filter((a) => a.periodEnd) } : {}),
    ...(d.aiaAllocated?.length ? { aiaAllocated: d.aiaAllocated.filter((a) => a.periodEnd) } : {}),
    ...(d.closeInvestmentHolding !== undefined && d.closeInvestmentHolding !== null ? { closeInvestmentHolding: d.closeInvestmentHolding } : {}),
    ...(d.loanRelationshipBasis ? { loanRelationshipBasis: d.loanRelationshipBasis } : {}),
    ...(d.ledgerFrom && d.taxBroughtForward ? { taxBroughtForward: d.taxBroughtForward } : {}),
    ...(d.within === 'dormant' ? { withinChargeFrom: null } : d.within === 'on' && d.withinOn ? { withinChargeFrom: d.withinOn } : {}),
    ...(d.tradeOn ? { tradeStartedOn: d.tradeOn } : {}),
  };
}

type BroughtForward = NonNullable<CompanyBooksSetup['taxBroughtForward']>;
const BROUGHT_FORWARD: [keyof BroughtForward, string][] = [
  ['mainPool', 'Main pool'],
  ['specialPool', 'Special rate pool'],
  ['preTradingExpenditure', 'Pre-trading expenditure'],
  ['tradingLosses', 'Trading losses (from 1 April 2017)'],
  ['nonTradingDeficits', 'Non-trading deficits (from 1 April 2017)'],
  ['tradingLossesBefore2017', 'Trading losses (before 1 April 2017)'],
  ['nonTradingDeficitsBefore2017', 'Non-trading deficits (before 1 April 2017)'],
];

/** What the Corporation Tax computation needs to know beside the books: close investment-holding status, associated companies and the AIA shared, by CT period, and figures brought forward. */
function CorporationTaxFields({ d, set, ctPeriods }: { d: Draft; set: (patch: Partial<Draft>) => void; ctPeriods: CompanyBooksResponse['periods']['ct'] }) {
  const ends = [...ctPeriods].reverse().map((p) => p.end);
  const assoc = d.associatedCompanies ?? [];
  const clampCount = (v: number | undefined) => Math.min(99, Math.max(0, Math.round(v ?? 0)));
  const straddles = (end: string) => {
    const p = ctPeriods.find((x) => x.end === end);
    return Boolean(p && financialYearOf(p.start) !== financialYearOf(p.end));
  };
  const aia = d.aiaAllocated ?? [];
  const bf = d.taxBroughtForward;
  const periodSelect = (value: string, onChange: (v: string) => void) => (
    <Select aria-label="Corporation Tax period" value={value} onChange={(e) => onChange(e.target.value)} className="w-56">
      <option value="">Choose a period…</option>
      {[...new Set([...ends, value].filter(Boolean))].map((e) => (
        <option key={e} value={e}>
          {(() => {
            const p = ctPeriods.find((x) => x.end === e);
            return p ? formatSpan(p.start, p.end) : `to ${formatDate(e)}`;
          })()}
        </option>
      ))}
    </Select>
  );
  return (
    <div className="grid gap-4 border-t border-line pt-4">
      <span className="text-[12.5px] font-medium text-ink-2">Corporation Tax</span>
      <Field label="Close investment-holding company" className="sm:max-w-xl" hint={`${CIHC_TEST} A close company is one controlled by five or fewer people, or by its directors. It is for you to decide.`}>
        <Select value={d.closeInvestmentHolding === undefined || d.closeInvestmentHolding === null ? '' : d.closeInvestmentHolding ? 'yes' : 'no'} onChange={(e) => set({ closeInvestmentHolding: e.target.value === '' ? null : e.target.value === 'yes' })}>
          <option value="">Not said</option>
          <option value="no">No: it exists to trade (or another permitted purpose)</option>
          <option value="yes">Yes: it pays the main rate</option>
        </Select>
      </Field>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-medium text-ink-2">Associated companies</span>
        {assoc.map((a, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            {periodSelect(a.periodEnd, (periodEnd) => set({ associatedCompanies: assoc.map((x, j) => (j === i ? { ...x, periodEnd } : x)) }))}
            <NumberInput aria-label="Number of associated companies" value={a.count} onValue={(v) => set({ associatedCompanies: assoc.map((x, j) => (j === i ? { ...x, count: clampCount(v) } : x)) })} className="w-20 tabular" />
            {straddles(a.periodEnd) && (
              <>
                <span className="text-[12.5px] text-ink-3">in its first financial year; in its second</span>
                <NumberInput aria-label="Number in its second financial year (empty: the same)" value={a.secondYear} onValue={(v) => set({ associatedCompanies: assoc.map((x, j) => (j === i ? { periodEnd: x.periodEnd, count: x.count, ...(v === undefined ? {} : { secondYear: clampCount(v) }) } : x)) })} className="w-20 tabular" />
              </>
            )}
            <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label="Take it away" onClick={() => set({ associatedCompanies: assoc.filter((_, j) => j !== i) })} />
          </div>
        ))}
        <div>
          <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => set({ associatedCompanies: [...assoc, { periodEnd: ends.find((e) => !assoc.some((a) => a.periodEnd === e)) ?? '', count: 0 }] })}>
            Say how many for a period
          </Button>
        </div>
        <span className="text-[12px] text-ink-3">{ASSOCIATED_TEST} The small profits limits are divided by one more than the number. For a period over 1 April, give the second financial year’s number when it differs (a company associated only in one part does not reduce the other’s limits, CTM03640). A period with none said is taken as none.</span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[12.5px] font-medium text-ink-2">Annual investment allowance shared</span>
        {aia.map((a, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            {periodSelect(a.periodEnd, (periodEnd) => set({ aiaAllocated: aia.map((x, j) => (j === i ? { ...x, periodEnd } : x)) }))}
            <NumberInput aria-label="Allowance allocated to this company" value={a.amount} onValue={(v) => set({ aiaAllocated: aia.map((x, j) => (j === i ? { ...x, amount: Math.max(0, v ?? 0) } : x)) })} className="sensitive w-32 tabular" />
            <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label="Take it away" onClick={() => set({ aiaAllocated: aia.filter((_, j) => j !== i) })} />
          </div>
        ))}
        <div>
          <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => set({ aiaAllocated: [...aia, { periodEnd: ends.find((e) => !aia.some((a) => a.periodEnd === e)) ?? '', amount: 0 }] })}>
            Give its share for a period
          </Button>
        </div>
        <span className="text-[12px] text-ink-3">A company in a group, or controlled by the same person as a related company (sharing premises or mainly the same activities), shares one annual investment allowance with them, allocated as they choose (CAA 2001 ss51B–51N). Give what is allocated to this one; with none given, it has the whole limit.</span>
      </div>
      <Field label="Interest between Corporation Tax periods" className="sm:max-w-xl" hint="When a period of account holds two Corporation Tax periods, interest received and paid is shared between them by days (CTA 2009 s307(2A)–(2B)). Where that would work unreasonably or unjustly, it is what accounts drawn up for each period would recognise instead (s307(2C)): each amount over the days it covers, else on its day.">
        <Select value={d.loanRelationshipBasis ?? 'time'} onChange={(e) => set({ loanRelationshipBasis: e.target.value === 'accrued' ? 'accrued' : undefined })}>
          <option value="time">By days (the default)</option>
          <option value="accrued">As accrued to each period (s307(2C))</option>
        </Select>
      </Field>
      {d.ledgerFrom && (
        <div className="flex flex-col gap-1.5">
          <Checkbox checked={Boolean(bf)} onChange={(v) => set({ taxBroughtForward: v ? {} : undefined })} label="Give the tax figures carried forward to these books (from its last Corporation Tax computation)" />
          {bf && (
            <div className="grid gap-3 sm:grid-cols-3">
              {BROUGHT_FORWARD.map(([k, label]) => (
                <Field key={k} label={label}>
                  <NumberInput value={bf[k]} onValue={(v) => set({ taxBroughtForward: { ...bf, [k]: v === undefined ? undefined : Math.max(0, v) } })} className="sensitive tabular" />
                </Field>
              ))}
            </div>
          )}
          <span className="text-[12px] text-ink-3">Its books start mid-life, so the written-down values of its pools, losses and deficits carried forward, and pre-trading expenditure not yet relieved, come from its last computation. Those of periods beginning before 1 April 2017 are relieved more narrowly: trading losses only against the same trade’s profits (CTA 2010 s45), deficits only against non-trading profits (CTA 2009 s457). Empty is nil; ticking with all empty says there are none.</span>
        </div>
      )}
    </div>
  );
}

/** What the server's check calls each field, as the form does. */
const FIELDS = {
  incorporatedOn: 'Incorporated on',
  accountingReferenceDate: 'Accounting reference date',
  periods: 'Accounting periods that differ',
  ctPeriods: 'Corporation Tax periods that differ',
  withinChargeFrom: 'Within the charge from',
  tradeStartedOn: 'Trade started on',
  registeredFrom: 'Registered from',
  firstPeriodEnd: 'First period ends',
  deregisteredOn: 'Deregistered on',
  schedule: 'Returns',
  paye: 'Has a PAYE scheme',
  confirmationStatement: 'Next confirmation statement made up to',
  deadlinesFrom: 'List deadlines from',
  ledgerFrom: 'Its books start on',
  policies: 'Depreciation policies',
  associatedCompanies: 'Associated companies',
  aiaAllocated: 'Annual investment allowance shared',
  taxBroughtForward: 'The tax figures carried forward',
  lockedThrough: 'Books locked through',
};

/** `justSaved`: these are the records as this form last saved them, in a form drawn afresh for them. */
export function BooksForm({ view, justSaved = false, onSaved }: { view: CompanyBooksResponse; justSaved?: boolean; onSaved?: (updatedAt: string) => void }) {
  const toast = useToast();
  const [d, setD] = useState<Draft>(() => draftOf(view.books));
  const button = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLDivElement>(null);
  const { saving, error, filed, save, confirm, edited } = useFiledVatSave<{ updatedAt: string }>(
    (confirmed) => api(`/companies/${view.company.id}/books`, { method: 'PUT', body: { books: setupOf(d), was: view.books?.updatedAt ?? null, company: view.company.id, ...(confirmed ? { confirmFiledPeriods: confirmed } : {}) } }),
    (r) => {
      toast({ tone: 'good', text: 'Saved' });
      onSaved?.(r.updatedAt);
    },
  );
  // Refused or asked, the keyboard goes on from what was said; saved, from where it was.
  useFocusAfter(saving, () => question.current ?? button.current);
  useEffect(() => {
    if (justSaved) refocus(button.current);
  }, [justSaved]);
  // Any edit takes back what was being confirmed, whenever it is made: it was asked of another change.
  const set = (patch: Partial<Draft>) => {
    edited();
    setD((x) => ({ ...x, ...patch }));
  };
  const vat = d.vat!;
  const setVat = (patch: Partial<NonNullable<Draft['vat']>>) => set({ vat: { ...vat, ...patch } });
  const ard = d.accountingReferenceDate;
  const [ardMonth = 0, ardDay = 0] = ard ? ard.split('-').map(Number) : [];
  const defaultArd = view.accountingReferenceDate?.isDefault ? formatMonthDay(view.accountingReferenceDate.value) : 'the last day of the month of its anniversary';
  const nextConfirmation = view.deadlines.find((x) => x.kind === 'confirmation' && x.status !== 'done');
  return (
    <Card title="Its records" description="Its dates and registrations, as its certificates and Companies House show them. The deadlines are worked out from these.">
      {/* Nothing may be changed while a save is on its way: what comes back is said of what was sent. */}
      <fieldset disabled={saving} className="grid min-w-0 gap-5">
        <legend className="sr-only">Its records</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Incorporated on">
            <Input type="date" value={d.incorporatedOn} max={today()} onChange={(e) => set({ incorporatedOn: e.target.value })} required />
          </Field>
          <div className="flex flex-col gap-1">
            <span className="text-[12.5px] font-medium text-ink-2">Accounting reference date</span>
            <div className="flex gap-2">
              <Select
                aria-label="Accounting reference date: month"
                value={ardMonth ? String(ardMonth) : ''}
                onChange={(e) => {
                  const m = Number(e.target.value);
                  set({ accountingReferenceDate: m ? `${String(m).padStart(2, '0')}-${String(DAYS_IN[m - 1] === 29 ? 28 : DAYS_IN[m - 1]).padStart(2, '0')}` : undefined });
                }}
                className="w-40"
              >
                <option value="">The default</option>
                {MONTHS.map((m, i) => (
                  <option key={m} value={i + 1}>
                    {m}
                  </option>
                ))}
              </Select>
              {ardMonth > 0 && (
                <Select aria-label="Accounting reference date: day" value={String(ardDay)} onChange={(e) => set({ accountingReferenceDate: `${String(ardMonth).padStart(2, '0')}-${e.target.value.padStart(2, '0')}` })} className="w-24">
                  {Array.from({ length: ardMonth === 2 ? 28 : DAYS_IN[ardMonth - 1]! }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      {ardMonth === 2 && n === 28 ? 'last' : n}
                    </option>
                  ))}
                </Select>
              )}
            </div>
            <span className="text-[12px] text-ink-3">{ard ? `The day each period ends: ${formatMonthDay(ard)}.` : `The default is ${defaultArd} (CA 2006 s391(4)).`} A later change is a period below.</span>
          </div>
        </div>
        <PeriodsField label="Accounting periods that differ" hint="A period shortened or extended by notice (CA 2006 s392), never over 18 months: copy it from the Companies House register (the app does not check the 5-year limit on extensions, s392(3)). The next ones follow on from its end." value={d.periods} onChange={(periods) => set({ periods })} />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Within the charge to Corporation Tax" hint="From when it carried on business or had income, interest on its bank account included (CTA 2009 s9): its first Corporation Tax period starts then.">
            <Select value={d.within} onChange={(e) => set({ within: e.target.value as Draft['within'] })}>
              <option value="assumed">From incorporation (assumed)</option>
              <option value="on">From a day</option>
              <option value="dormant">Dormant for Corporation Tax</option>
            </Select>
          </Field>
          {d.within === 'on' && (
            <Field label="Within the charge from">
              <Input type="date" value={d.withinOn} onChange={(e) => set({ withinOn: e.target.value })} />
            </Field>
          )}
          {d.within === 'dormant' && <p className="self-end text-[12px] text-ink-3">No CT600 or payment is listed. If HMRC sends a notice to deliver a Company Tax Return, one is due all the same: add its period below.</p>}
          <Field label="Trade started on" hint="Starting to trade ends a Corporation Tax period (CTA 2009 s10(1)(d)). Empty: not yet, or not known.">
            <Input type="date" value={d.tradeOn} onChange={(e) => set({ tradeOn: e.target.value })} />
          </Field>
        </div>
        <PeriodsField label="Corporation Tax periods that differ" hint="As HMRC’s notice sets them, each 12 months at most (CTA 2009 s10)." value={d.ctPeriods} onChange={(ctPeriods) => set({ ctPeriods })} />

        <div className="grid gap-3 border-t border-line pt-4">
          <Checkbox checked={d.hasVat} onChange={(v) => set({ hasVat: v })} label="Registered for VAT" />
          {d.hasVat && (
            <div className="grid gap-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="Registered from">
                  <Input
                    type="date"
                    value={vat.registeredFrom}
                    onChange={(e) => {
                      const from = e.target.value;
                      // The first schedule applies from registration.
                      setVat({ registeredFrom: from, schedule: vat.schedule.map((s, i) => (i === 0 ? { ...s, from } : s)) });
                    }}
                  />
                </Field>
                <Field label="First period ends" hint="Only when HMRC set one other than its stagger’s.">
                  <Input type="date" value={vat.firstPeriodEnd ?? ''} onChange={(e) => setVat({ firstPeriodEnd: e.target.value || undefined })} />
                </Field>
                <Field label="Deregistered on" hint="The effective date of cancellation HMRC gives: from this day it is not registered.">
                  <Input type="date" value={vat.deregisteredOn ?? ''} onChange={(e) => setVat({ deregisteredOn: e.target.value || undefined })} />
                </Field>
              </div>
              <p className="text-xs text-ink-3">
                {view.books?.vat ? (
                  <>
                    {VAT_SCHEME_LABELS[vatSchemeOn(view.books.vat, today()).scheme]}. Saving here leaves it as it is: change it on the{' '}
                    <Link to={`/company/${view.company.id}/vat`} className="text-accent underline underline-offset-2">
                      VAT tab
                    </Link>
                    .
                  </>
                ) : (
                  'It is taken to use cash accounting: VAT when paid (VAT Notice 731). Another scheme can be set on the VAT tab once this is saved.'
                )}
              </p>
              <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium text-ink-2">Returns</span>
                {vat.schedule.map((s, i) => (
                  <div key={i} className="flex flex-wrap items-center gap-2">
                    <span className="w-12 text-[12.5px] text-ink-3">{i === 0 ? 'From' : 'Then'}</span>
                    <Input type="date" aria-label="From" value={s.from} disabled={i === 0} onChange={(e) => setVat({ schedule: vat.schedule.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)) })} className="w-40" />
                    <Select aria-label="How often" value={s.stagger} onChange={(e) => setVat({ schedule: vat.schedule.map((x, j) => (j === i ? { ...x, stagger: e.target.value as VatStagger } : x)) })} className="min-w-0 flex-1 sm:max-w-lg">
                      {VAT_STAGGERS.map((st) => (
                        <option key={st} value={st}>
                          {VAT_STAGGER_LABELS[st]}
                        </option>
                      ))}
                    </Select>
                    {i > 0 && <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label="Take this change away" onClick={() => setVat({ schedule: vat.schedule.filter((_, j) => j !== i) })} />}
                  </div>
                ))}
                <div>
                  <Button size="sm" icon={<Plus className="size-3.5" />} onClick={() => setVat({ schedule: [...vat.schedule, { from: '', stagger: vat.schedule.at(-1)!.stagger }] })}>
                    HMRC changed how often
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="grid gap-3 border-t border-line pt-4">
          <Checkbox checked={d.hasPaye} onChange={(v) => set({ hasPaye: v })} label="Has a PAYE scheme (a record only, for now)" />
          {d.hasPaye && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="From">
                <Input type="date" value={d.paye?.from ?? ''} onChange={(e) => set({ paye: { ...d.paye, from: e.target.value } })} />
              </Field>
              <Field label="Closed on">
                <Input type="date" value={d.paye?.closedOn ?? ''} onChange={(e) => set({ paye: { from: d.paye?.from ?? '', ...(e.target.value ? { closedOn: e.target.value } : {}) } })} />
              </Field>
            </div>
          )}
        </div>

        <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
          <Field label="Next confirmation statement made up to" hint={`As Companies House shows it. Empty: worked out${nextConfirmation ? ` (${formatDate(nextConfirmation.period.end)})` : ''}.`}>
            <Input type="date" value={d.confirmationStatement?.nextMadeUpTo ?? ''} onChange={(e) => set({ confirmationStatement: e.target.value ? { nextMadeUpTo: e.target.value } : undefined })} />
          </Field>
          <Field label="List deadlines from" hint="Deadlines due before this day and not recorded here are left out: settled before you kept its books here.">
            <Input type="date" value={d.deadlinesFrom ?? ''} onChange={(e) => set({ deadlinesFrom: e.target.value || undefined })} />
          </Field>
          <Field label="Its books start on" hint="Taken over mid-life: before this day nothing posts but journals marked as opening balances. Empty: from its first record.">
            <Input type="date" value={d.ledgerFrom ?? ''} onChange={(e) => set({ ledgerFrom: e.target.value || undefined })} />
          </Field>
        </div>

        <CorporationTaxFields d={d} set={set} ctPeriods={view.periods.ct} />

        <PoliciesField value={d.policies ?? []} onChange={(policies) => set({ policies })} convention={d.depreciationMonths} onConvention={(depreciationMonths) => set({ depreciationMonths })} />

        <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
          <Field label="Books locked through" hint="Set to a period’s end when its accounts are recorded as filed: nothing that changes a posting on or before it is written (codings, journals, links, marks, assets, policies). A correction goes through a journal in a later period.">
            <Input type="date" value={d.lockedThrough ?? ''} onChange={(e) => set({ lockedThrough: e.target.value || undefined })} />
          </Field>
          {view.books?.lockedThrough && d.lockedThrough !== view.books.lockedThrough && (
            <Callout tone="warn" title="Moving the lock">
              {d.lockedThrough && d.lockedThrough > view.books.lockedThrough
                ? 'Later: more of the books are kept as they are.'
                : `Earlier or none: the books of periods whose accounts are filed (to ${formatDate(view.books.lockedThrough)}) can then be changed, and will no longer match what was filed. Do it only to put right a filing that was itself wrong (accounts revised under CA 2006 s454).`}
            </Callout>
          )}
        </div>

      </fieldset>
      <div className="mt-5 flex flex-col gap-3">
        {filed.length > 0 ? (
          <FiledVatQuestion periods={filed} onConfirm={confirm} at={question}>
            What was filed was right for the periods it was filed for. Go on only to put right a date or a schedule recorded wrongly: the filings themselves are not changed, only what they are compared with.
          </FiledVatQuestion>
        ) : (
          error && (
            <Callout tone="bad">
              <PrivateText>{plainRefusal(error.message, FIELDS)}</PrivateText>
            </Callout>
          )
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button ref={button} variant="primary" saves loading={saving} disabled={filed.length > 0 || !d.incorporatedOn || (d.policies ?? []).some((p) => !p.months)} onClick={save}>
            Save
          </Button>
          {view.books && (
            <span className="text-[12px] text-ink-3">
              Last set {formatDate(view.books.updatedAt.slice(0, 10))} {view.books.setBy === 'agent' ? 'from an agent’s proposal you applied' : 'by you'}.
            </span>
          )}
        </div>
      </div>
    </Card>
  );
}

/** The Settings tab: its records, then its filings. */
export function SettingsTab({ view, onRecord }: { view: CompanyBooksResponse; onRecord: () => void }) {
  const [saved, setSaved] = useState<string>();
  return (
    <>
      {/* Keyed by the company too: switching company never leaves one's draft under another's id. */}
      <NumberFields><BooksForm key={`${view.company.id}:${view.books?.updatedAt ?? ''}`} view={view} justSaved={saved !== undefined && view.books?.updatedAt === saved} onSaved={setSaved} /></NumberFields>
      <FilingsCard view={view} onRecord={onRecord} />
    </>
  );
}
