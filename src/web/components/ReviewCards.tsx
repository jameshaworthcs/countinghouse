// What an import holds beside its accounts' rows, each a card to check before it is committed: tax
// figures, pay earned on a timesheet and jobs. A payslip in full, HMRC's records and schedules, which
// few documents have, are files of their own, loaded when one does (components/review/).

import { FIGURE_KINDS } from '../../shared/enums';
import type { Draft, DraftJob, Employment, Figure } from '../../shared/schema';
import { useApi } from '../lib/api';
import { cn, formatMonth } from '../lib/format';
import { usePrefs } from '../lib/prefs';
import { Badge, Card, Checkbox, Field, Input, Money, NumberInput, Select, TableScroll, tableClasses } from './ui';

export function FiguresEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  // A timesheet's earned pay has its own card (EarnedEditor).
  const shown = draft.figures.filter((f) => f.kind !== 'earned_pay');
  if (!shown.length) return null;
  const set = (key: string, patch: Partial<Draft['figures'][number]>) => onChange((d) => ({ ...d, figures: d.figures.map((f) => (f.key === key ? { ...f, ...patch } : f)) }));
  // Who paid, as one name per payer on the document: renaming it renames it on all its figures.
  const payers = [...new Set(shown.flatMap((f) => (f.payer ? [f.payer] : [])))];
  const rename = (from: string, to: string) => {
    const name = to.trim();
    if (name && name !== from) onChange((d) => ({ ...d, figures: d.figures.map((f) => (f.payer === from ? { ...f, payer: name } : f)) }));
  };
  return (
    <Card title="Tax figures" description="Standalone figures for Self Assessment (P60, interest certificates, pension statements)">
      {payers.length > 0 && (
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          {payers.map((p) => (
            <Field key={p} label={payers.length > 1 ? `Paid by (${p})` : 'Paid by'} hint="Give an employer the name its P60 has: payslips and P60s under different names count as different jobs">
              <Input defaultValue={p} onBlur={(e) => rename(p, e.target.value)} onKeyDown={(e) => e.key === 'Enter' && rename(p, e.currentTarget.value)} />
            </Field>
          ))}
        </div>
      )}
      {/* On a phone the label and tax year go under what it is, so the table fits. */}
      <TableScroll label="Tax figures">
        <table className={tableClasses.table}>
          <thead>
            <tr>
              <th className={cn(tableClasses.th, 'w-7 pl-2 pr-1 sm:w-auto sm:px-4')}>
                <span className="sr-only">Record it</span>
              </th>
              <th className={cn(tableClasses.th, 'px-1.5 sm:px-4')}>What</th>
              <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Label on document</th>
              <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Tax year</th>
              <th className={cn(tableClasses.th, 'pl-1.5 pr-2 text-right sm:px-4')}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((f) => {
              const label = (
                <>
                  {f.label}
                  {f.payer && payers.length > 1 && <div className="text-xs text-ink-3">{f.payer}</div>}
                  {f.taxCode && <div className="text-xs text-ink-3">Tax code {f.taxCode}</div>}
                </>
              );
              const year = <Input value={f.taxYear ?? ''} onChange={(e) => set(f.key, { taxYear: e.target.value || undefined })} placeholder="2025/26" className="h-8 w-24" aria-label="Tax year" />;
              return (
                <tr key={f.key} className={f.include ? '' : 'text-ink-3'}>
                  <td className={cn(tableClasses.td, 'w-7 pl-2 pr-1 align-top sm:w-auto sm:px-4 sm:align-middle')}>
                    <Checkbox checked={f.include} onChange={(v) => set(f.key, { include: v })} ariaLabel={`Record ${f.label}`} />
                  </td>
                  <td className={cn(tableClasses.td, 'px-1.5 sm:px-4')}>
                    <Select value={f.kind} onChange={(e) => set(f.key, { kind: e.target.value as typeof f.kind })} className="h-8 w-full max-w-[144px] pr-6 pl-2 text-[13px] sm:max-w-none sm:min-w-40 sm:pr-8 sm:pl-3" aria-label={`What ${f.label} is`}>
                      {FIGURE_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {k.replace(/_/g, ' ')}
                        </option>
                      ))}
                    </Select>
                    {f.duplicateOf && <span className="text-xs text-ink-3">already stored</span>}
                    <div className="mt-1 flex flex-col gap-1 text-[13px] sm:hidden">
                      <div>{label}</div>
                      {year}
                    </div>
                  </td>
                  <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>{label}</td>
                  <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>{year}</td>
                  <td className={cn(tableClasses.td, tableClasses.num, 'pl-1.5 pr-2 align-top sm:px-4 sm:align-middle')}>
                    <NumberInput value={f.amount} onValue={(v) => set(f.key, { amount: v ?? 0 })} className="h-8 w-[104px] px-1.5 text-right text-[13px] sm:w-28 sm:px-2" aria-label={`Amount of ${f.label}`} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
    </Card>
  );
}

/**
 * The jobs a document is about: each matched to a job of yours (by its PAYE reference, payroll number
 * or a name it has had) or set up as a new one. Choosing another moves all its figures and records.
 */
export function JobsEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  const jobs = useApi<Employment[]>(['employments'], draft.jobs?.length ? '/employments' : null);
  const { privacy } = usePrefs();
  if (!draft.jobs?.length) return null;
  const set = (key: string, target: DraftJob['target']) => onChange((d) => ({ ...d, jobs: (d.jobs ?? []).map((j) => (j.key === key ? { ...j, target, matchedBy: 'you' as const } : j)) }));
  const BY = { payeReference: 'its PAYE reference', payrollNumber: 'your payroll number', name: 'a name it has had', hmrc: 'HMRC’s record of a payment with the same pay and tax', you: 'you' } as const;
  return (
    <Card title="Jobs" description="The job of yours each employer on this document is. Its pay figures and HMRC’s records go under it.">
      <div className="flex flex-col gap-3">
        {draft.jobs.map((j) => (
          <div key={j.key} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-end">
            <div className="text-[13px]">
              <div className="font-medium text-ink">{j.employer}</div>
              <div className="text-xs text-ink-3">
                {j.payeReference && (
                  <>
                    PAYE <span className="sensitive">{j.payeReference}</span> ·{' '}
                  </>
                )}
                {j.payrollNumber && (
                  <>
                    payroll no. <span className="sensitive">{j.payrollNumber}</span> ·{' '}
                  </>
                )}
                {j.matchedBy ? `matched by ${BY[j.matchedBy]}` : 'no job of yours has it'}
              </div>
            </div>
            <Field label="Is your job">
              <Select
                value={j.target.mode === 'existing' ? j.target.employmentId : 'new'}
                onChange={(e) => set(j.key, e.target.value === 'new' ? { mode: 'new', employment: { id: j.target.mode === 'new' ? j.target.employment.id : j.employer.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'job', employer: j.employer } } : { mode: 'existing', employmentId: e.target.value })}
              >
                {(jobs.data ?? []).map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.employer}
                    {/* Two jobs of one name are told apart by their PAYE reference, which a list cannot blur: only then. */}
                    {x.payeReference && (jobs.data ?? []).some((y) => y !== x && y.employer === x.employer) && !privacy ? ` (${x.payeReference})` : ''}
                  </option>
                ))}
                <option value="new">A new job: {j.target.mode === 'new' ? j.target.employment.employer : j.employer}</option>
              </Select>
            </Field>
          </div>
        ))}
      </div>
    </Card>
  );
}

/**
 * A timesheet's earned pay, period by period, and the payroll that pays it: the employer as its
 * payslips name it, whose payslips its months are matched to (FORMULAS.md §17, "Earned pay").
 */
export function EarnedEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  const earned = draft.figures.filter((f) => f.kind === 'earned_pay');
  const stored = useApi<Figure[]>(['figures'], earned.length ? '/figures' : null);
  if (!earned.length) return null;
  const set = (key: string, patch: Partial<Draft['figures'][number]>) => onChange((d) => ({ ...d, figures: d.figures.map((f) => (f.key === key ? { ...f, ...patch } : f)) }));
  const payers = [...new Set(earned.map((f) => f.payer ?? ''))];
  // Payrolls: the employers your payslips name.
  const payrolls = [...new Set((stored.data ?? []).filter((f) => f.kind === 'gross_pay' && f.periodStart && f.payer).map((f) => f.payer!))].sort();
  const link = (payer: string, paidBy: string) => onChange((d) => ({ ...d, figures: d.figures.map((f) => (f.kind === 'earned_pay' && (f.payer ?? '') === payer ? { ...f, paidBy: paidBy || undefined } : f)) }));
  const days = (v: number | undefined) => (v === undefined ? '—' : String(Math.round(v * 100) / 100));
  return (
    <Card title="Work and pay earned" description="Pay for work on a timesheet, before it is paid. It is not income until a payslip pays it, so it counts in no tax year; until then the overview shows it as pending, beside your estate rather than in it.">
      <div className="mb-3 grid gap-3 sm:grid-cols-2">
        {payers.map((p) => {
          const paidBy = earned.find((f) => (f.payer ?? '') === p)?.paidBy ?? '';
          const options = [...new Set([...payrolls, ...(paidBy ? [paidBy] : [])])].filter((x) => x !== p);
          return (
            <Field key={p} label={payers.length > 1 ? `Paid through (${p || 'no name'})` : 'Paid through'} hint="The employer as its payslips name it: these months are matched to its payslips">
              <Select value={paidBy} onChange={(e) => link(p, e.target.value)}>
                <option value="">{p ? `${p}, as on the timesheet` : 'Not linked'}</option>
                {options.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            </Field>
          );
        })}
      </div>
      <TableScroll label="Pay earned">
        <table className={tableClasses.table}>
          <thead>
            <tr>
              <th className={tableClasses.th}>
                <span className="sr-only">Record it</span>
              </th>
              <th className={tableClasses.th}>Work in</th>
              <th className={cn(tableClasses.th, 'text-right')}>Days worked</th>
              <th className={cn(tableClasses.th, 'text-right')}>Holiday</th>
              <th className={cn(tableClasses.th, 'text-right')}>Rate</th>
              <th className={cn(tableClasses.th, 'text-right')}>Earned</th>
            </tr>
          </thead>
          <tbody>
            {earned.map((f) => (
              <tr key={f.key} className={f.include ? '' : 'text-ink-3'}>
                <td className={tableClasses.td}>
                  <Checkbox checked={f.include} onChange={(v) => set(f.key, { include: v })} ariaLabel={`Record the work in ${f.periodEnd ? formatMonth(f.periodEnd) : f.label}`} />
                </td>
                <td className={tableClasses.td}>
                  {f.periodEnd ? formatMonth(f.periodEnd) : '—'}
                  <div className="text-xs text-ink-3">
                    {[f.work?.role, f.label].filter(Boolean).join(' · ')}
                  </div>
                  {f.duplicateOf && <span className="text-xs text-ink-3">already stored</span>}
                  {f.replaces && (
                    <Badge tone="warn">
                      replaces <Money value={f.replaces.amount} /> from an earlier upload
                    </Badge>
                  )}
                </td>
                <td className={cn(tableClasses.td, tableClasses.num)}>{f.work?.hoursWorked !== undefined && f.work.daysWorked === undefined ? `${days(f.work.hoursWorked)} h` : days(f.work?.daysWorked)}</td>
                <td className={cn(tableClasses.td, tableClasses.num)}>{days(f.work?.holidayDays)}</td>
                <td className={cn(tableClasses.td, tableClasses.num)}>{f.work?.rate !== undefined ? <><Money value={f.work.rate} /> a {f.work.ratePer ?? 'day'}</> : '—'}</td>
                <td className={cn(tableClasses.td, tableClasses.num)}>
                  <NumberInput value={f.amount} onValue={(v) => set(f.key, { amount: v ?? 0 })} className="h-8 w-28 text-right" aria-label={`Earned in ${f.periodEnd ? formatMonth(f.periodEnd) : f.label}`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </Card>
  );
}
