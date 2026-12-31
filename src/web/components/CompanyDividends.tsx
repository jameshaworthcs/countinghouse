// A company's Dividends tab (docs/FORMULAS.md §22, "Dividends declared", "Salary and dividends"): what its
// books show could be declared today, the dividends it declared against the reserves on their day, each
// one's vouchers and board minutes to print or save, and what a salary and a dividend come to in tax on
// figures you type. Everything but the last from the company's own routes; nothing here is a figure of yours.

import { Download, FileText, Pencil, Plus, Printer, ScrollText, Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { CompanyCodingResponse, CompanyDividendsResponse, DividendReserves, DividendsAvailable, DividendView } from '../../shared/api';
import { formatDate, today } from '../../shared/dates';
import { fromMinor, toMinor } from '../../shared/money';
import type { CompanyDividendInput } from '../../shared/schema';
import { api, useApi, useApiMutation } from '../lib/api';
import { usePublicDemo } from '../lib/data';
import { dividendSums, givenBy, type DividendSplit, type HolderShares, type RecordedSums } from '../lib/dividend';
import { download, saveText } from '../lib/download';
import { plainRefusal } from '../lib/errors';
import { useFocusAfter } from '../lib/focus';
import { cn, plural } from '../lib/format';
import { Pence } from './CompanyMoney';
import { SalaryModelCard } from './CompanySalaryModel';
import { PrivateText } from './Private';
import { Button, Callout, Card, Checkbox, Dialog, DialogForm, EmptyState, failedToLoad, Field, Input, LoadState, Money, NumberInput, Segmented, Select, StaleNote, Stat, StatusBadge, tableClasses, TableScroll, Textarea, useToast } from './ui';

// ─── What could be declared today ───────────────────────────────────────────────────────────────────

function AvailableCard({ a }: { a: DividendsAvailable }) {
  return (
    <section className="flex flex-col gap-3" aria-label="Profits available for a dividend today">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Available for a dividend today" value={<Pence value={a.available} />} sub={a.tax.unknown ? 'before Corporation Tax, which is not known' : 'the reserve less dividends unpaid and tax'} className="col-span-2 lg:col-span-1" />
        <Stat label="Profit and loss reserve" value={<Pence value={a.reserve} />} />
        <Stat label="Declared, not yet paid" value={<Pence value={a.unpaid} />} />
        <Stat label="Corporation Tax not posted" value={a.tax.unknown ? 'Not known' : <Pence value={a.tax.estimated} />} sub={a.tax.unknown ? undefined : 'estimated, taken off'} className="col-span-2 lg:col-span-1" />
      </div>
      {a.notes.map((n) =>
        // The tax estimated is said beside its figure too; the rest needs something of you.
        a.tax.estimated && n === a.notes[0] ? (
          <p key={n} className="text-[13px] text-ink-3">
            <PrivateText>{n}</PrivateText>
          </p>
        ) : (
          <Callout key={n} tone="warn">
            <PrivateText>{n}</PrivateText>
          </Callout>
        ),
      )}
    </section>
  );
}

// ─── Its papers ─────────────────────────────────────────────────────────────────────────────────────

const PAPERS = { voucher: 'Dividend voucher', minutes: 'Board minutes' } as const;
type Paper = keyof typeof PAPERS;

/**
 * A dividend's voucher or minutes as the page it prints as. Shown in a frame of its own that may run no
 * script, load nothing and reach nothing of the app; the page opens its print window for it.
 */
function PaperDialog({ companyId, d, kind, onClose }: { companyId: string; d: DividendView; kind: Paper; onClose: () => void }) {
  const toast = useToast();
  const frame = useRef<HTMLIFrameElement>(null);
  const path = `/company-books/${companyId}/dividends/${d.id}/${kind}`;
  const name = `${kind === 'voucher' ? 'dividend-voucher' : 'board-minutes'}-${companyId}-${d.declaredOn}`;
  const q = useApi<string>(['company-dividend-paper', companyId, d.id, kind], `${path}?format=html`);
  const text = useApiMutation(() => download(`${path}?format=text`, `${name}.txt`, 'text/plain'), { onError: (e) => toast({ tone: 'bad', text: e.message }) });
  const title = kind === 'voucher' && d.shareholders.length > 1 ? 'Dividend vouchers' : PAPERS[kind];
  return (
    <Dialog
      open
      wide
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={`For the dividend declared on ${formatDate(d.declaredOn)}. Made here and sent nowhere: check every name, share and figure before a director signs it.`}
      footer={
        <div className="flex flex-1 flex-wrap justify-end gap-2">
          <Button icon={<Download className="size-4" aria-hidden />} loading={text.isPending} onClick={() => text.mutate(undefined)}>
            Plain text
          </Button>
          <Button icon={<Download className="size-4" aria-hidden />} disabled={!q.data} onClick={() => saveText(q.data!, `${name}.html`, 'text/html')}>
            HTML
          </Button>
          <Button variant="primary" icon={<Printer className="size-4" aria-hidden />} disabled={!q.data} onClick={() => frame.current?.contentWindow?.print()}>
            Print
          </Button>
        </div>
      }
    >
      {!q.data ? <LoadState query={q} what="this document" /> : <iframe ref={frame} title={`${title}, ${formatDate(d.declaredOn)}`} srcDoc={q.data} sandbox="allow-same-origin allow-modals" className="sensitive h-[60dvh] w-full rounded-lg border border-line bg-white" />}
    </Dialog>
  );
}

// ─── Recording one ──────────────────────────────────────────────────────────────────────────────────

/** A row or a journal of the company's that paid a dividend, to name on the dividend it paid. */
interface Payment {
  id: string;
  kind: 'row' | 'journal';
  date: string;
  words: string;
  /** Pounds, positive. */
  amount: number;
}
/** The company's payments coded to dividends, and its journals that credit one, newest first. */
export function dividendPayments(coding: Pick<CompanyCodingResponse, 'rows' | 'journals'> | undefined): Payment[] {
  const rows = (coding?.rows ?? []).flatMap((r): Payment[] => {
    const lines = r.books?.lines?.length ? r.books.lines : r.books?.ledger ? [{ ledger: r.books.ledger, amount: r.amount }] : [];
    const minor = lines.filter((l) => l.ledger === 'dividends').reduce((s, l) => s - toMinor(l.amount), 0);
    return r.side === 'company' && minor > 0 ? [{ id: r.id, kind: 'row', date: r.date, words: r.payee ?? r.description, amount: fromMinor(minor) }] : [];
  });
  const journals = (coding?.journals ?? []).flatMap((j): Payment[] => {
    const minor = j.lines.filter((l) => l.ledger === 'dividends').reduce((s, l) => s + toMinor(l.amount), 0);
    return minor > 0 ? [{ id: j.id, kind: 'journal', date: j.date, words: j.memo, amount: fromMinor(minor) }] : [];
  });
  return [...rows, ...journals].sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

interface DividendDraft {
  declaredOn: string;
  paidOn: string;
  kind: 'interim' | 'final';
  shareClass: string;
  by: 'total' | 'rate';
  figure: number | undefined;
  holders: HolderShares[];
  /** The sums as they were when the figure was last turned from a total to a rate or back. */
  kept?: RecordedSums;
  director: string;
  location: string;
  note: string;
  payments: string[];
}
/** A dividend being changed as it is, its figure the one it was given by; a new one with the shareholders, class and director of the last, and nothing else of it. */
export function draftOf(d: DividendView | undefined, last: DividendView | undefined): DividendDraft {
  const from = d ?? last;
  const by = d ? givenBy(d) : 'total';
  return {
    declaredOn: d?.declaredOn ?? today(),
    paidOn: d?.paidOn ?? '',
    kind: d?.interimOrFinal ?? 'interim',
    shareClass: from?.shareClass ?? 'Ordinary',
    by,
    figure: by === 'rate' ? d?.ratePerShare : d?.totalAmount,
    holders: from?.shareholders.map((h) => ({ name: h.name, shares: h.shares })) ?? [{ name: '', shares: undefined }],
    director: from?.directorName ?? '',
    location: d?.meetingLocation ?? '',
    note: d?.note ?? '',
    payments: [...(d?.transactionIds ?? []), ...(d?.journalIds ?? [])],
  };
}

/** The draft with its figure given the other way: the same dividend, until the figure or a holding is changed. */
export function switchTo(f: DividendDraft, by: DividendDraft['by'], sums: DividendSplit | undefined): DividendDraft {
  if (!sums) return { ...f, by };
  const { amounts, ...rest } = sums;
  return { ...f, by, figure: by === 'total' ? sums.totalAmount : sums.ratePerShare, kept: { ...rest, shareholders: f.holders.map((h, i) => ({ name: h.name, shares: h.shares!, amount: amounts[i]! })) } };
}

/** The draft's sums: those of the record until its figure or a holding is changed, so a new note never moves the rate declared. */
export const draftSums = (f: DividendDraft, d?: DividendView): DividendSplit | undefined => dividendSums(f, f.holders, f.kept, d);

/** The dividend as the API takes it, with its sums. */
export function dividendInput(f: DividendDraft, sums: DividendSplit): CompanyDividendInput {
  // Rows named on it that are no longer coded to dividends stay named until they are unticked.
  const rowIds = f.payments.filter((id) => id.startsWith('tx_'));
  const journalIds = f.payments.filter((id) => id.startsWith('jnl_'));
  return {
    declaredOn: f.declaredOn,
    ...(f.paidOn ? { paidOn: f.paidOn } : {}),
    shareClass: f.shareClass.trim(),
    sharesHeld: sums.sharesHeld,
    ratePerShare: sums.ratePerShare,
    totalAmount: sums.totalAmount,
    shareholders: f.holders.map((h, i) => ({ name: h.name.trim(), shares: h.shares!, amount: sums.amounts[i]! })),
    directorName: f.director.trim(),
    ...(f.location.trim() ? { meetingLocation: f.location.trim() } : {}),
    interimOrFinal: f.kind,
    ...(rowIds.length ? { transactionIds: rowIds } : {}),
    ...(journalIds.length ? { journalIds } : {}),
    ...(f.note.trim() ? { note: f.note.trim() } : {}),
  };
}

/** What the server's check calls each field, as the form does. */
const FIELDS = { declaredOn: 'Declared on', paidOn: 'Paid on', shareClass: 'Class of share', totalAmount: 'Dividend in all', ratePerShare: 'Dividend a share', name: 'Shareholder', shares: 'Shares held', amount: 'Shares held', sharesHeld: 'Shares held', directorName: 'Director in the chair', meetingLocation: 'Where the board met', note: 'Note for the minutes', transactionIds: 'What paid it', journalIds: 'What paid it' };

function DividendDialog({ companyId, d, last, available, onClose }: { companyId: string; d?: DividendView; last?: DividendView | undefined; available: DividendsAvailable; onClose: () => void }) {
  const form = useId();
  const toast = useToast();
  const figureId = useId();
  const [f, setF] = useState<DividendDraft>(() => draftOf(d, last));
  const coding = useApi<CompanyCodingResponse>(['company-coding', companyId, 'all'], `/companies/${companyId}/coding`);
  const payments = dividendPayments(coding.data);
  const split = draftSums(f, d);
  const save = useApiMutation((body: CompanyDividendInput) => api(`/company-books/${companyId}/dividends${d ? `/${d.id}` : ''}`, { method: d ? 'PUT' : 'POST', body: body as unknown as Record<string, unknown> }), {
    onSuccess: () => {
      toast({ tone: 'good', text: d ? 'Dividend changed' : 'Dividend recorded' });
      onClose();
    },
  });
  const set = (p: Partial<DividendDraft>) => {
    if (save.error) save.reset();
    setF((x) => ({ ...x, ...p }));
  };
  const setHolder = (i: number, p: Partial<HolderShares>) => set({ holders: f.holders.map((h, j) => (j === i ? { ...h, ...p } : h)) });
  const ready = split && f.declaredOn && f.shareClass.trim() && f.director.trim() && f.holders.every((h) => h.name.trim());
  const submit = () => split && save.mutate(dividendInput(f, split));
  // On its own day the reserves are worked out by the books; today's are here to see before it is saved.
  const beyond = !d && split && f.declaredOn === today() && !available.tax.unknown && toMinor(split.totalAmount) > available.available;
  return (
    <Dialog
      open
      wide
      onOpenChange={(o) => !o && onClose()}
      title={d ? 'Change a dividend' : 'Record a dividend'}
      description="One the board declared. Recording it posts nothing: code its payment to Dividends on the Books tab, or write a journal crediting the director’s loan."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" saves loading={save.isPending} disabled={!ready} type="submit" form={form}>
            {d ? 'Save' : 'Record dividend'}
          </Button>
        </>
      }
    >
      <DialogForm id={form} onSave={submit} className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Declared on">
            <Input type="date" value={f.declaredOn} max={today()} onChange={(e) => set({ declaredOn: e.target.value })} />
          </Field>
          <Field label="Paid on (optional)">
            <Input type="date" value={f.paidOn} min={f.declaredOn || undefined} onChange={(e) => set({ paidOn: e.target.value })} />
          </Field>
          <Field label="Kind">
            <Select value={f.kind} onChange={(e) => set({ kind: e.target.value as DividendDraft['kind'] })}>
              <option value="interim">Interim: the directors’ own</option>
              <option value="final">Final: declared by the members</option>
            </Select>
          </Field>
        </div>

        <fieldset className="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
          <legend className="sr-only">Shares and amount</legend>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Class of share">
              <Input value={f.shareClass} maxLength={60} onChange={(e) => set({ shareClass: e.target.value })} />
            </Field>
            <div className="flex flex-col gap-1 sm:col-span-2">
              <label htmlFor={figureId} className="text-[13px] font-medium text-ink-2">
                {f.by === 'total' ? 'Dividend in all (£)' : 'Dividend a share (£)'}
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <NumberInput id={figureId} value={f.figure} onValue={(figure) => set({ figure })} className="w-40 tabular-nums" />
                <Segmented
                  label="How it is given"
                  value={f.by}
                  onChange={(by) => set(switchTo(f, by, split))}
                  options={[
                    { value: 'total', label: 'In all' },
                    { value: 'rate', label: 'A share' },
                  ]}
                />
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            {f.holders.map((h, i) => (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 sm:grid-cols-[minmax(0,1fr)_8rem_8rem_auto]">
                <Field label={f.holders.length > 1 ? `Shareholder ${i + 1}` : 'Shareholder'} className="col-span-2 sm:col-span-1">
                  <Input className="sensitive" value={h.name} maxLength={120} onChange={(e) => setHolder(i, { name: e.target.value })} />
                </Field>
                <Field label="Shares held">
                  <NumberInput value={h.shares} onValue={(shares) => setHolder(i, { shares })} className="tabular-nums" />
                </Field>
                <div className="flex h-9 items-center justify-end text-sm text-ink max-sm:hidden">{split ? <Money value={split.amounts[i]} /> : <span className="text-ink-3">—</span>}</div>
                <Button variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`Remove shareholder ${i + 1}`} disabled={f.holders.length === 1} onClick={() => set({ holders: f.holders.filter((_, j) => j !== i) })} />
              </div>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => set({ holders: [...f.holders, { name: '', shares: undefined }] })}>
                Add a shareholder
              </Button>
              {split && (
                <p className="text-[13px] text-ink-2">
                  <Money value={split.totalAmount} className="font-medium text-ink" /> on <span className="sensitive tabular-nums">{split.sharesHeld.toLocaleString('en-GB')}</span> shares
                </p>
              )}
            </div>
          </div>
          {beyond && (
            <Callout tone="warn">
              This is more than the <Pence value={available.available} /> the books show available today. A dividend may be paid only out of profits available for it (Companies Act 2006 s830).
            </Callout>
          )}
        </fieldset>

        <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2">
          <Field label="Director in the chair" hint="Signs the vouchers and the minutes.">
            <Input className="sensitive" value={f.director} maxLength={120} onChange={(e) => set({ director: e.target.value })} />
          </Field>
          <Field label="Where the board met (optional)">
            <Input className="sensitive" value={f.location} maxLength={200} onChange={(e) => set({ location: e.target.value })} />
          </Field>
          <Field label="Note for the minutes (optional)" className="sm:col-span-2">
            <Textarea className="sensitive" value={f.note} maxLength={500} rows={2} onChange={(e) => set({ note: e.target.value })} />
          </Field>
        </div>

        <fieldset className="min-w-0 border-t border-line pt-4">
          <legend className="sr-only">What paid it</legend>
          <div className="text-[13px] font-medium text-ink-2" aria-hidden>
            What paid it
          </div>
          <p className="mt-0.5 max-w-[65ch] text-xs text-ink-3">Tick each payment or journal of this dividend. With none ticked, the books match one by its amount when only one fits.</p>
          {!coding.data ? (
            <LoadState query={coding} what="the payments in the books" />
          ) : payments.length === 0 ? (
            <p className="mt-2 text-[13px] text-ink-3">Nothing is coded to Dividends in the books yet.</p>
          ) : (
            <ul className="mt-2 flex max-h-44 flex-col gap-1.5 overflow-y-auto">
              {payments.map((p) => (
                <li key={p.id}>
                  <Checkbox
                    checked={f.payments.includes(p.id)}
                    onChange={(on) => set({ payments: on ? [...f.payments, p.id] : f.payments.filter((x) => x !== p.id) })}
                    label={
                      <>
                        {formatDate(p.date)} · <span className="sensitive">{p.words}</span> · <Money value={p.amount} />
                        {p.kind === 'journal' && <span className="text-ink-3"> · journal</span>}
                      </>
                    }
                  />
                </li>
              ))}
            </ul>
          )}
        </fieldset>
        {save.error && (
          <Callout tone="bad">
            <PrivateText>{plainRefusal(save.error.message, FIELDS)}</PrivateText>
          </Callout>
        )}
      </DialogForm>
    </Dialog>
  );
}

// ─── The dividends declared ─────────────────────────────────────────────────────────────────────────

/** Whether the reserves covered it: yes; no, so it may be unlawful; or the books cannot say (tax not known, a payment that may be counted twice). */
export function lawful(r: DividendReserves): 'covered' | 'beyond' | 'unsettled' {
  if (r.sufficient) return 'covered';
  return r.after < 0 && r.after + (r.unmatched?.amount ?? 0) < 0 ? 'beyond' : 'unsettled';
}
function LawfulBadge({ r }: { r: DividendReserves }) {
  const l = lawful(r);
  return l === 'covered' ? <StatusBadge status="good">Covered by reserves</StatusBadge> : l === 'beyond' ? <StatusBadge status="bad">More than the reserves: may be unlawful</StatusBadge> : <StatusBadge status="warn">Not shown to be covered</StatusBadge>;
}

function PaidWords({ d }: { d: DividendView }) {
  const left = toMinor(d.totalAmount) - toMinor(d.paid.amount);
  if (d.paid.amount === 0) return <>Not paid in the books{d.paidOn ? `, to be paid on ${formatDate(d.paidOn)}` : ''}</>;
  if (left > 0)
    return (
      <>
        <Money value={d.paid.amount} /> paid so far, <Pence value={left} /> left
      </>
    );
  return <>Paid {d.paid.on ? formatDate(d.paid.on) : ''}</>;
}

function DividendItem({ d, payments, companyId, onEdit, onPaper, onDeleted }: { d: DividendView; payments: Payment[]; companyId: string; onEdit: () => void; onPaper: (k: Paper) => void; onDeleted: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const detail = useId();
  const bin = useRef<HTMLButtonElement>(null);
  const remove = useApiMutation(() => api(`/company-books/${companyId}/dividends/${d.id}`, { method: 'DELETE' }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Dividend taken away' });
      onDeleted();
    },
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  // Refused, it is still there to try again.
  useFocusAfter(remove.isPending, () => (remove.isError ? bin.current : null));
  const r = d.reserves;
  const named = [...(d.transactionIds ?? []), ...(d.journalIds ?? [])];
  const by = (named.length ? named : (d.paid.by ?? [])).map((id) => payments.find((p) => p.id === id) ?? { id, kind: id.startsWith('jnl_') ? ('journal' as const) : ('row' as const), date: '', words: '', amount: 0 });
  const several = d.shareholders.length > 1;
  return (
    <li className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{formatDate(d.declaredOn)}</span>
            <LawfulBadge r={r} />
          </div>
          <div className="mt-0.5 text-[13px] text-ink-3">
            {d.interimOrFinal === 'interim' ? 'Interim' : 'Final'} dividend on {d.shareClass} shares, {plural(d.shareholders.length, 'shareholder')} · <PaidWords d={d} />
          </div>
        </div>
        <Money value={d.totalAmount} className="text-base font-semibold text-ink" />
      </div>
      {r.warning && (
        <Callout tone={lawful(r) === 'beyond' ? 'bad' : 'warn'}>
          <PrivateText>{r.warning}</PrivateText>
        </Callout>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" icon={<ScrollText className="size-3.5" aria-hidden />} onClick={() => onPaper('voucher')}>
          {several ? 'Vouchers' : 'Voucher'}
        </Button>
        <Button size="sm" icon={<FileText className="size-3.5" aria-hidden />} onClick={() => onPaper('minutes')}>
          Board minutes
        </Button>
        <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={detail} onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide details' : 'Details'}
        </Button>
        <span className="flex gap-1 sm:ml-auto">
          <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" aria-hidden />} aria-label={`Change the dividend of ${formatDate(d.declaredOn)}`} onClick={onEdit}>
            Change
          </Button>
          <Button ref={bin} size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} aria-label={`Delete the dividend of ${formatDate(d.declaredOn)}`} loading={remove.isPending} onClick={() => confirm('Delete this dividend’s record? Its payment, and every posting, stay in the books.') && remove.mutate(undefined)}>
            Delete
          </Button>
        </span>
      </div>
      {open && (
        <div id={detail} className="grid gap-5 border-t border-line pt-3 lg:grid-cols-2">
          <div className="min-w-0">
            <h3 className="mb-1 text-[13px] font-medium text-ink">Shareholders</h3>
            <TableScroll label="Shareholders of this dividend">
              <table className={tableClasses.table} aria-label="Shareholders of this dividend">
                <thead>
                  <tr>
                    <th className={tableClasses.th}>Name</th>
                    <th className={cn(tableClasses.th, tableClasses.num)}>Shares</th>
                    <th className={cn(tableClasses.th, tableClasses.num)}>Dividend</th>
                  </tr>
                </thead>
                <tbody>
                  {d.shareholders.map((h, i) => (
                    <tr key={i}>
                      <td className={cn(tableClasses.td, '[overflow-wrap:anywhere]')}>
                        <span className="sensitive">{h.name}</span>
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num)}>
                        <span className="sensitive">{h.shares.toLocaleString('en-GB', { maximumFractionDigits: 6 })}</span>
                      </td>
                      <td className={cn(tableClasses.td, tableClasses.num)}>
                        <Money value={h.amount} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </div>
          <div className="flex min-w-0 flex-col gap-4 text-[13px]">
            <div>
              <h3 className="mb-1 font-medium text-ink">Reserves on {formatDate(r.on)}</h3>
              <dl className="flex flex-col gap-1">
                {(
                  [
                    ['Profit and loss reserve', r.reserve],
                    ...(r.committed ? [['Less declared before it, not paid', -r.committed]] : []),
                    ...(r.tax.estimated ? [['Less Corporation Tax not posted, estimated', -r.tax.estimated]] : []),
                    ['Available', r.available],
                    ['Left after this dividend', r.after],
                  ] as [string, number][]
                ).map(([k, v], i, all) => (
                  <div key={k} className={cn('flex justify-between gap-3', i >= all.length - 2 && 'font-medium')}>
                    <dt className="text-ink-2">{k}</dt>
                    <dd>
                      <Pence value={v} />
                    </dd>
                  </div>
                ))}
              </dl>
              {r.notes.map((n) => (
                <p key={n} className="mt-1.5 text-xs text-ink-3">
                  <PrivateText>{n}</PrivateText>
                </p>
              ))}
            </div>
            <div>
              <h3 className="mb-1 font-medium text-ink">Paid by</h3>
              {by.length === 0 ? (
                <p className="text-ink-3">
                  No payment is named or matched. Code it to Dividends on the{' '}
                  <Link to={`/company/${companyId}/books`} className="text-accent underline underline-offset-2">
                    Books tab
                  </Link>
                  , then name it here.
                </p>
              ) : (
                <ul className="flex flex-col gap-0.5 text-ink-2">
                  {by.map((p) => (
                    <li key={p.id}>
                      {p.date ? (
                        <>
                          {formatDate(p.date)} · <span className="sensitive">{p.words}</span> · <Money value={p.amount} />
                        </>
                      ) : (
                        <span className="font-mono text-xs">{p.id}</span>
                      )}
                      <span className="text-ink-3">
                        {p.kind === 'journal' ? ' · journal' : ''}
                        {named.length ? '' : ' · matched by its amount'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {d.note && (
              <p className="text-ink-2">
                <span className="font-medium text-ink">Note:</span> <PrivateText>{d.note}</PrivateText>
              </p>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

/** The Dividends tab. */
export function DividendsTab({ companyId }: { companyId: string }) {
  const publicDemo = usePublicDemo();
  const q = useApi<CompanyDividendsResponse>(['company-dividends', companyId], `/company-books/${companyId}/dividends`);
  const coding = useApi<CompanyCodingResponse>(['company-coding', companyId, 'all'], `/companies/${companyId}/coding`);
  /** Recording a new one (`{}`), or changing one. */
  const [editing, setEditing] = useState<{ d?: DividendView } | null>(null);
  const [paper, setPaper] = useState<{ d: DividendView; kind: Paper } | null>(null);
  const record = useRef<HTMLButtonElement>(null);
  const v = q.data;
  if (failedToLoad(q) || !v || v.company.id !== companyId) return <LoadState query={q} what="the dividends" />;
  const payments = dividendPayments(coding.data);
  return (
    <div className="flex flex-col gap-5">
      <StaleNote query={q} />
      <LoadState query={coding} what="the payments that paid them" compact />
      <AvailableCard a={v.today} />
      <Card
        title="Dividends declared"
        description="Each against the reserves the books show on its day (Companies Act 2006 s830), with its papers."
        padded={false}
        actions={
          <Button ref={record} size="sm" variant="primary" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setEditing({})}>
            Record dividend
          </Button>
        }
      >
        {v.dividends.length === 0 ? (
          <div className="border-t border-line p-5">
            <EmptyState compact title="No dividends recorded">
              Record each one the board declares. Its vouchers and the minutes are then made here, and what is left to declare takes it into account.
            </EmptyState>
          </div>
        ) : (
          <ul className="divide-y divide-line border-t border-line">
            {v.dividends.map((d) => (
              <DividendItem key={d.id} d={d} payments={payments} companyId={companyId} onEdit={() => setEditing({ d })} onPaper={(kind) => setPaper({ d, kind })} onDeleted={() => record.current?.focus()} />
            ))}
          </ul>
        )}
      </Card>
      {/* It is worked out by a POST, which the read-only demo refuses. */}
      {!publicDemo && <SalaryModelCard companyId={companyId} />}
      {editing && <DividendDialog companyId={companyId} {...(editing.d ? { d: editing.d } : {})} last={v.dividends[0]} available={v.today} onClose={() => setEditing(null)} />}
      {paper && <PaperDialog companyId={companyId} d={paper.d} kind={paper.kind} onClose={() => setPaper(null)} />}
    </div>
  );
}
