// What a company has filed and paid: the dialog that records one (from a deadline, or from Settings),
// and the list of them on its Settings tab.

import { Plus, Trash2 } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { CompanyBooksResponse } from '../../shared/api';
import { FILING_KIND_LABELS, type CompanyDeadline } from '../../shared/company-books';
import { formatDate, formatSpan, today } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import type { CompanyFiling, CompanyFilingInput, CompanyFilingKind, MicroEntityLines, VatBoxes } from '../../shared/schema';
import { api, useApiMutation } from '../lib/api';
import { cn } from '../lib/format';
import { Button, Card, Dialog, DialogForm, EmptyState, Field, Input, Money, NumberInput, Select, TableScroll, tableClasses, useToast } from './ui';

// ─── Filings ─────────────────────────────────────────────────────────────────────────────────────

const VAT_BOXES: [keyof VatBoxes, string, boolean][] = [
  ['vatDueSales', 'Box 1: VAT due on sales', false],
  ['vatDueAcquisitions', 'Box 2: VAT due on acquisitions', false],
  ['totalVatDue', 'Box 3: total VAT due', false],
  ['vatReclaimedCurrPeriod', 'Box 4: VAT reclaimed', false],
  ['netVatDue', 'Box 5: net VAT', false],
  ['totalValueSalesExVAT', 'Box 6: sales before VAT', true],
  ['totalValuePurchasesExVAT', 'Box 7: purchases before VAT', true],
  ['totalValueGoodsSuppliedExVAT', 'Box 8: goods to the EU', true],
  ['totalAcquisitionsExVAT', 'Box 9: goods from the EU', true],
];
type SheetLetter = keyof MicroEntityLines;
const LINE_LABELS: Record<SheetLetter, string> = {
  A: 'Called up share capital not paid',
  B: 'Fixed assets',
  C: 'Current assets',
  D: 'Prepayments and accrued income',
  E: 'Creditors: due within one year',
  F: 'Net current assets (liabilities)',
  G: 'Total assets less current liabilities',
  H: 'Creditors: due after more than one year',
  I: 'Provisions for liabilities',
  J: 'Accruals and deferred income',
  K: 'Capital and reserves',
};
const SHEET_LINES = Object.keys(LINE_LABELS) as SheetLetter[];
const KINDS = Object.keys(FILING_KIND_LABELS) as CompanyFilingKind[];

interface FilingDraft {
  kind: CompanyFilingKind;
  periodStart: string;
  periodEnd: string;
  filedOn: string;
  reference: string;
  boxes: Partial<Record<keyof VatBoxes, number>>;
  lines: Partial<Record<SheetLetter, number>>;
  amount: number | undefined;
}

const blankFiling = (d?: CompanyDeadline): FilingDraft => ({ kind: d?.kind ?? 'vat', periodStart: d?.period.start && d.kind !== 'confirmation' ? d.period.start : '', periodEnd: d?.period.end ?? '', filedOn: today(), reference: '', boxes: {}, lines: {}, amount: undefined });

/** The filing as the API takes it, with only the figures given. */
function filingOf(f: FilingDraft): CompanyFilingInput {
  const base = { periodEnd: f.periodEnd, filedOn: f.filedOn, ...(f.periodStart ? { periodStart: f.periodStart } : {}), ...(f.reference.trim() ? { reference: f.reference.trim() } : {}) };
  switch (f.kind) {
    case 'vat': {
      const given = VAT_BOXES.every(([k]) => f.boxes[k] !== undefined);
      return { kind: 'vat', ...base, ...(given ? { figures: f.boxes as VatBoxes } : {}) };
    }
    case 'accounts': {
      const lines = Object.fromEntries(Object.entries(f.lines).filter(([, v]) => v !== undefined));
      return { kind: 'accounts', ...base, ...(Object.keys(lines).length ? { figures: lines } : {}) };
    }
    case 'ct600':
      return { kind: 'ct600', ...base, ...(f.amount !== undefined ? { figures: { taxPayable: f.amount } } : {}) };
    case 'ct-payment':
      return { kind: 'ct-payment', ...base, ...(f.amount !== undefined ? { figures: { amount: f.amount } } : {}) };
    case 'confirmation':
      return { kind: 'confirmation', periodEnd: f.periodEnd, filedOn: f.filedOn, ...(f.reference.trim() ? { reference: f.reference.trim() } : {}) };
  }
}

/** Record something the company filed or paid; `deadline` fills in what it is and its period. */
export function FilingDialog({ companyId, deadline, onClose }: { companyId: string; deadline?: CompanyDeadline | undefined; onClose: () => void }) {
  const form = useId();
  const toast = useToast();
  const [f, setF] = useState<FilingDraft>(() => blankFiling(deadline));
  const set = (patch: Partial<FilingDraft>) => setF((x) => ({ ...x, ...patch }));
  const add = useApiMutation(() => api(`/companies/${companyId}/filings`, { method: 'POST', body: filingOf(f) }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Recorded' });
      onClose();
    },
  });
  // Boxes 3 and 5 as the others give them, to check what you typed.
  const b = f.boxes;
  const box3 = b.vatDueSales !== undefined && b.vatDueAcquisitions !== undefined ? fromMinor(toMinor(b.vatDueSales) + toMinor(b.vatDueAcquisitions)) : undefined;
  const box5 = b.totalVatDue !== undefined && b.vatReclaimedCurrPeriod !== undefined ? fromMinor(Math.abs(toMinor(b.totalVatDue) - toMinor(b.vatReclaimedCurrPeriod))) : undefined;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      wide
      title="Record a filing"
      description="Something the company filed or paid: its kind, the period it is for, and the day."
      footer={
        <>
          {add.error && <span role="alert" className="mr-auto self-center text-[12px] text-bad-ink">{add.error.message}</span>}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" saves loading={add.isPending} disabled={!f.periodEnd || !f.filedOn} type="submit" form={form}>
            Record
          </Button>
        </>
      }
    >
      <DialogForm id={form} onSave={() => add.mutate(undefined)} className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="What">
            <Select value={f.kind} onChange={(e) => set({ kind: e.target.value as CompanyFilingKind })}>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {FILING_KIND_LABELS[k]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Reference" hint="A submission receipt or payment reference, if you have one.">
            <Input value={f.reference} maxLength={60} onChange={(e) => set({ reference: e.target.value })} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          {f.kind !== 'confirmation' && (
            <Field label="Period from">
              <Input type="date" value={f.periodStart} onChange={(e) => set({ periodStart: e.target.value })} />
            </Field>
          )}
          <Field label={f.kind === 'confirmation' ? 'Made up to' : f.kind === 'accounts' ? 'Balance sheet date' : 'Period to'}>
            <Input type="date" value={f.periodEnd} onChange={(e) => set({ periodEnd: e.target.value })} />
          </Field>
          <Field label={f.kind === 'ct-payment' ? 'Paid on' : 'Filed on'}>
            <Input type="date" value={f.filedOn} max={today()} onChange={(e) => set({ filedOn: e.target.value })} />
          </Field>
        </div>
        {f.kind === 'vat' && (
          <div>
            <div className="mb-2 text-[13px] font-medium text-ink-2">Its nine boxes (optional: all of them, or none)</div>
            <div className="grid gap-3 sm:grid-cols-3">
              {VAT_BOXES.map(([k, label, whole]) => (
                <Field key={k} label={label} hint={k === 'totalVatDue' && box3 !== undefined ? `Boxes 1 + 2: ${box3.toFixed(2)}` : k === 'netVatDue' && box5 !== undefined ? `Boxes 3 − 4: ${box5.toFixed(2)}` : whole ? 'Whole pounds' : undefined}>
                  <NumberInput value={b[k]} onValue={(v) => set({ boxes: { ...b, [k]: v } })} className="sensitive tabular" />
                </Field>
              ))}
            </div>
          </div>
        )}
        {f.kind === 'accounts' && (
          <details>
            <summary className="cursor-pointer text-[13px] font-medium text-ink-2">Its balance sheet, micro-entity lines A–K (optional, whole pounds)</summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              {SHEET_LINES.map((l) => (
                <Field key={l} label={`${l}: ${LINE_LABELS[l]}`}>
                  <NumberInput value={f.lines[l]} onValue={(v) => set({ lines: { ...f.lines, [l]: v } })} className="sensitive tabular" />
                </Field>
              ))}
            </div>
          </details>
        )}
        {(f.kind === 'ct600' || f.kind === 'ct-payment') && (
          <Field label={f.kind === 'ct600' ? 'Tax payable (optional; 0 says there is nothing to pay)' : 'Amount paid (optional; 0 says there is no tax to pay)'} className="sm:w-60">
            <NumberInput value={f.amount} onValue={(v) => set({ amount: v })} className="sensitive tabular" />
          </Field>
        )}
      </DialogForm>
    </Dialog>
  );
}

function FilingFigures({ f }: { f: CompanyFiling }) {
  const figure = (label: string, value: number, decimals?: number) => (
    <span>
      {label} <Money value={value} className="tabular" {...(decimals !== undefined ? { decimals } : {})} />
    </span>
  );
  if (f.kind === 'vat' && f.figures) return figure('Box 5', f.figures.netVatDue);
  if (f.kind === 'ct600' && f.figures) return figure('Tax', f.figures.taxPayable);
  if (f.kind === 'ct-payment' && f.figures) return f.figures.amount === 0 ? <span>No tax to pay</span> : figure('Paid', f.figures.amount);
  if (f.kind === 'accounts' && f.figures?.K !== undefined) return figure('Capital and reserves', f.figures.K, 0);
  return null;
}

export function FilingsCard({ view, onRecord }: { view: CompanyBooksResponse; onRecord: () => void }) {
  const toast = useToast();
  const remove = useApiMutation((id: string) => api(`/companies/${view.company.id}/filings/${id}`, { method: 'DELETE' }), { onSuccess: () => toast({ tone: 'good', text: 'Taken away' }) });
  const filings = useMemo(() => [...(view.books?.filings ?? [])].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd) || a.kind.localeCompare(b.kind)), [view.books]);
  return (
    <Card
      title="Filings"
      description="What it has filed and paid. Each does the deadline of its kind and period."
      padded={false}
      actions={
        <Button size="sm" icon={<Plus className="size-3.5" />} onClick={onRecord}>
          Record a filing
        </Button>
      }
    >
      {filings.length === 0 ? (
        <div className="p-5">
          <EmptyState title="Nothing recorded yet">Record its accounts, confirmation statements, CT600s, Corporation Tax paid and VAT returns as they are filed.</EmptyState>
        </div>
      ) : (
        <TableScroll label="Filings">
          <table className={tableClasses.table}>
            <thead>
              <tr>
                <th className={tableClasses.th}>What</th>
                <th className={tableClasses.th}>Period</th>
                <th className={tableClasses.th}>Filed</th>
                <th className={tableClasses.th}>Reference</th>
                <th className={tableClasses.th}>Figures</th>
                <th className={tableClasses.th}>
                  <span className="sr-only">Take away</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filings.map((f) => (
                <tr key={f.id}>
                  <td className={tableClasses.td}>
                    {FILING_KIND_LABELS[f.kind]}
                    {f.addedBy === 'agent' && <span className="ml-1.5 text-[12px] text-ink-3">· from a proposal</span>}
                  </td>
                  <td className={cn(tableClasses.td, 'whitespace-nowrap')}>{f.periodStart ? formatSpan(f.periodStart, f.periodEnd) : formatDate(f.periodEnd)}</td>
                  <td className={cn(tableClasses.td, 'whitespace-nowrap')}>{formatDate(f.filedOn)}</td>
                  <td className={cn(tableClasses.td, 'sensitive')}>{f.reference ?? ''}</td>
                  <td className={tableClasses.td}>
                    <FilingFigures f={f} />
                  </td>
                  <td className={cn(tableClasses.td, 'text-right')}>
                    <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" />} aria-label={`Take away the ${FILING_KIND_LABELS[f.kind].toLowerCase()} to ${formatDate(f.periodEnd)}`} loading={remove.isPending && remove.variables === f.id} onClick={() => remove.mutate(f.id)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {remove.error && <p role="alert" className="px-5 pb-3 text-[12px] text-bad-ink">{remove.error.message}</p>}
    </Card>
  );
}
