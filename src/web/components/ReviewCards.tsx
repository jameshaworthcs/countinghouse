// What an import holds beside its accounts' rows, each a card to check before it is committed: tax
// figures, a payslip in full, pay earned on a timesheet, jobs, HMRC's records and schedules.

import { Fragment, type ReactNode } from 'react';
import { formatDate, formatMonth } from '../../shared/dates';
import { FIGURE_KINDS, type Draft, type DraftJob, type Employment, type ExtractedHmrc, type Figure, type PayslipLine, type PayslipYtdKey } from '../../shared/schema';
import { useApi } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, money, plural } from '../lib/format';
import { usePrefs } from '../lib/prefs';
import { PrivateText } from './Private';
import { CategorySelect } from './TransactionList';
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
              <th className={tableClasses.th}>
                <span className="sr-only">Record it</span>
              </th>
              <th className={tableClasses.th}>What</th>
              <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Label on document</th>
              <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Tax year</th>
              <th className={cn(tableClasses.th, 'text-right')}>Amount</th>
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
                  <td className={cn(tableClasses.td, 'align-top sm:align-middle')}>
                    <Checkbox checked={f.include} onChange={(v) => set(f.key, { include: v })} ariaLabel={`Record ${f.label}`} />
                  </td>
                  <td className={tableClasses.td}>
                    <Select value={f.kind} onChange={(e) => set(f.key, { kind: e.target.value as typeof f.kind })} className="h-8 min-w-48 text-[13px]" aria-label={`What ${f.label} is`}>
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
                  <td className={cn(tableClasses.td, tableClasses.num, 'align-top sm:align-middle')}>
                    <NumberInput value={f.amount} onValue={(v) => set(f.key, { amount: v ?? 0 })} className="h-8 w-24 text-right sm:w-28" aria-label={`Amount of ${f.label}`} />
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

const YTD_LABELS: Record<PayslipYtdKey, string> = {
  gross: 'Gross pay',
  taxable: 'Taxable pay',
  tax: 'Tax',
  ni: 'National Insurance',
  niEmployer: 'Employer’s NI',
  niablePay: 'Pay for NI',
  pension: 'Pension (you)',
  pensionEmployer: 'Pension (employer)',
  studentLoan: 'Student loan',
  ssp: 'Statutory sick pay',
  smp: 'Statutory maternity pay',
  taxCredit: 'Tax credit',
};

function PayslipLines({ title, lines, total }: { title: string; lines: PayslipLine[]; total?: number | undefined }) {
  return (
    <div>
      <div className="mb-1 text-xs font-medium text-ink-3">{title}</div>
      <ul className="flex flex-col gap-0.5 text-[13px]">
        {lines.map((l, i) => (
          <li key={i} className="flex justify-between gap-3">
            <span className="min-w-0 truncate text-ink-2">
              {l.label}
              {l.quantity !== undefined && l.rate !== undefined && (
                <span className="text-ink-3">
                  {' '}
                  (<span className="sensitive">{l.quantity}</span> × <Money value={l.rate} />)
                </span>
              )}
            </span>
            <Money value={l.amount} />
          </li>
        ))}
        {!lines.length && <li className="text-ink-3">None</li>}
        {total !== undefined && (
          <li className="mt-1 flex justify-between gap-3 border-t border-line pt-1 font-medium">
            <span>Total</span>
            <Money value={total} />
          </li>
        )}
      </ul>
    </div>
  );
}

/**
 * A payslip read in full: its lines, totals, codes and year-to-date column, kept beside its tax
 * figures (docs/DATA_FORMAT.md, payslips.jsonl).
 */
export function PayslipEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  if (!draft.payslips?.length) return null;
  const set = (key: string, include: boolean) => onChange((d) => ({ ...d, payslips: (d.payslips ?? []).map((p) => (p.key === key ? { ...p, include } : p)) }));
  return (
    <>
      {draft.payslips.map((d) => {
        const p = d.record;
        const facts: ReactNode[] = [
          p.periodLabel ?? (p.periodEnd ? formatMonth(p.periodEnd) : ''),
          p.periodNumber ? `month ${p.periodNumber}` : '',
          `paid ${formatDate(p.payDate)}`,
          p.taxCode ? `code ${p.taxCode}${p.cumulative === false ? ' M1' : ''}` : '',
          p.niLetter ? `NI letter ${p.niLetter}` : '',
          p.payrollNumber && (
            <>
              payroll no. <span className="sensitive">{p.payrollNumber}</span>
            </>
          ),
          p.payMethod ?? '',
          p.department ?? '',
        ].filter(Boolean);
        const ytd = (Object.keys(YTD_LABELS) as PayslipYtdKey[]).filter((k) => p.yearToDate[k] !== undefined);
                return (
          <Card key={d.key} title="The payslip in full" description={
              <>
                {p.employer}
                {p.otherNames.length ? ` (also ${p.otherNames.join(', ')})` : ''}:{' '}
                {facts.map((f, i) => (
                  <Fragment key={i}>
                    {i > 0 && ' · '}
                    {f}
                  </Fragment>
                ))}
                . Kept beside its tax figures, with the lines that are not tax figures (a cycle scheme, say) and its year to date.
              </>
            }>
            <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
              <Checkbox checked={d.include} onChange={(v) => set(d.key, v)} label="Keep the payslip in full" />
              {d.duplicateOf && <span className="text-xs text-ink-3">already stored</span>}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <PayslipLines title="Payments" lines={p.payments} total={p.totals.payments} />
              <PayslipLines title="Deductions" lines={p.deductions} total={p.totals.deductions} />
            </div>
            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ink-2">
              {p.totals.net !== undefined && (
                <span>
                  Net pay <Money value={p.totals.net} className="font-semibold text-ink" />
                </span>
              )}
              {p.totals.taxable !== undefined && <span>Taxable pay <Money value={p.totals.taxable} /></span>}
              {p.totals.nonTaxable ? <span>Not taxed <Money value={p.totals.nonTaxable} /></span> : null}
              {(p.employerCosts.ni !== undefined || p.employerCosts.pension !== undefined) && (
                <span>
                  Employer paid: {p.employerCosts.ni !== undefined && <>NI <Money value={p.employerCosts.ni} /></>}
                  {p.employerCosts.ni !== undefined && p.employerCosts.pension !== undefined && ', '}
                  {p.employerCosts.pension !== undefined && <>pension <Money value={p.employerCosts.pension} /></>}
                </span>
              )}
            </div>
            {ytd.length > 0 && (
              <div className="mt-3">
                <div className="mb-1 text-xs font-medium text-ink-3">Year to date</div>
                <dl className="grid grid-cols-1 gap-x-6 gap-y-0.5 text-[13px] sm:grid-cols-2">
                  {ytd.map((k) => (
                    <div key={k} className="flex justify-between gap-3">
                      <dt className="text-ink-2">{YTD_LABELS[k]}</dt>
                      <dd>
                        <Money value={p.yearToDate[k]} />
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </Card>
        );
      })}
    </>
  );
}

/** HMRC's words with their amounts hidden in privacy mode, and the reference and number that say whose job it is. */
function Identifiers({ children }: { children: string }) {
  return children.split(/((?:PAYE|payroll no\.) [^ ·]+)/).map((part, i) => (i % 2 ? <span key={i} className="sensitive">{part}</span> : <PrivateText key={i}>{part}</PrivateText>));
}

/** One HMRC record in a line: what it is, its date, what it says, and its amount when it has one. */
function describeHmrc(r: ExtractedHmrc): { what: string; date: string; detail: string; amount?: number } {
  const code = (c: string, cumulative: boolean) => `${c}${cumulative ? '' : ' week 1/month 1'}`;
  switch (r.type) {
    case 'payment':
      return { what: 'Payment reported', date: r.payDate, detail: `${r.employer ?? ''}: tax ${money(r.tax)}${r.ni !== undefined ? `, NI ${money(r.ni)}` : ''}`, amount: r.taxablePay };
    case 'tax-code':
      return { what: 'Tax code', date: r.date, detail: `${r.employer ?? ''}: ${code(r.code, r.cumulative)}` };
    case 'employment':
      return {
        what: 'Job details',
        date: r.asOf,
        detail: [
          r.employer,
          r.payeReference ? `PAYE ${r.payeReference}` : '',
          r.payrollNumber ? `payroll no. ${r.payrollNumber}` : '',
          r.startedOn ? `started ${formatDate(r.startedOn)}` : '',
          r.endedOn ? `ended ${formatDate(r.endedOn)}` : '',
          r.code ? `code ${code(r.code, r.cumulative ?? true)}` : '',
          r.estimatedPay !== undefined ? `HMRC estimates ${money(r.estimatedPay)} for the year` : '',
          r.leavingPay !== undefined ? `P45 pay ${money(r.leavingPay)}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
    case 'event':
      return { what: 'PAYE account', date: r.date, detail: r.text, ...(r.amount !== undefined ? { amount: r.amount } : {}) };
    case 'settlement':
      return {
        what: `Tax year ${r.taxYear} settled`,
        date: r.asOf,
        detail: `${r.outcome === 'underpaid' ? 'Tax was still owed' : r.outcome === 'overpaid' ? 'Tax was overpaid' : 'Nothing owed either way'}${r.calculatedOn ? ` (worked out ${formatDate(r.calculatedOn)})` : ''}${r.payments.length ? `; paid ${r.payments.map((x) => `${money(x.amount)} on ${formatDate(x.date)} by ${x.how}`).join(', ')}` : ''}; ${money(r.outstanding)} outstanding`,
        ...(r.amount !== undefined ? { amount: r.amount } : {}),
      };
    case 'ni-year':
      return {
        what: `NI record ${r.taxYear}`,
        date: r.asOf,
        detail: `${r.status === 'full' ? 'Full year' : r.status === 'not-full' ? 'Not a full year' : r.status === 'not-available' ? 'Not available yet' : (r.text ?? '')}${r.contributions.length ? `: ${r.contributions.map((c) => `${c.kind}${c.amount !== undefined ? ` ${money(c.amount)}` : ''}`).join(', ')}` : ''}${r.voluntaryCost !== undefined ? `; a voluntary contribution of ${money(r.voluntaryCost)}${r.payBy ? ` by ${formatDate(r.payBy)}` : ''} fills it` : ''}`,
      };
    case 'state-pension-forecast':
      return {
        what: 'State Pension forecast',
        date: r.asOf,
        detail: `${money(r.weekly)} a week${r.payableFrom ? ` from ${formatDate(r.payableFrom)}` : ''}${r.qualifyingYears !== undefined ? `; ${r.qualifyingYears} qualifying years${r.yearsNeeded !== undefined ? ` (${r.yearsNeeded} needed for any)` : ''}` : ''}${r.maximum ? '; the most you can get' : ''}`,
        amount: r.annual,
      };
  }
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

const PAYMENT_STATUS_WORDS: Record<string, string> = { paid: 'Paid', due: 'Due', scheduled: 'Expected', awaiting: 'Awaiting confirmation', cancelled: 'Cancelled' };

/**
 * The schedules on this document (docs/INGESTION.md, "Schedules"): each the agreement it records, new
 * or filling in one recorded already, with its payments as the document gives them and the recorded
 * payments they are. Its category is what its payments take: change it here before committing.
 */
export function AgreementsEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  const { accountName } = useAppData();
  if (!draft.agreements?.length) return null;
  const set = (key: string, patch: Partial<NonNullable<Draft['agreements']>[number]>) => onChange((d) => ({ ...d, agreements: (d.agreements ?? []).map((a) => (a.key === key ? { ...a, ...patch } : a)) }));
  return (
    <Card title="Schedules" description="Payments this document says are due, made or expected, kept as an agreement: its payments take its category as they come, and each is checked against what was paid." padded={false}>
      <div className="divide-y divide-line border-t border-line">
        {draft.agreements.map((d) => {
          const a = d.record;
          const toYou = a.direction === 'in';
          const who = toYou ? `${a.counterparty} pays you${a.accountId ? `, lent through ${accountName(a.accountId)}` : ''}` : a.paidBy ? `${a.paidBy} pays ${a.counterparty} for you${a.accountId ? `, from ${accountName(a.accountId)}` : ''}` : `You pay ${a.counterparty}`;
          const explained = new Map(d.explains.map((e) => [e.index, e]));
          return (
            <div key={d.key} className="px-5 py-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2.5">
                  <Checkbox checked={d.include} onChange={(v) => set(d.key, { include: v })} ariaLabel={`Record ${a.name}`} />
                  <span className="min-w-0">
                    <span className="block font-medium text-ink">{a.name}</span>
                    <span className="block text-[13px] text-ink-3">
                      {who}
                      {a.total !== undefined && (
                        <>
                          {' '}
                          · <Money value={a.total} /> in all
                        </>
                      )}
                    </span>
                    <span className="mt-0.5 block text-[13px] text-ink-3">
                      {d.target.mode === 'new' ? (
                        <Badge tone="accent">New agreement</Badge>
                      ) : d.adds && d.adds.payments + d.adds.statuses > 0 ? (
                        <Badge tone="neutral">
                          Fills in the one recorded: {[d.adds.payments ? plural(d.adds.payments, 'new payment') : '', d.adds.statuses ? plural(d.adds.statuses, 'newer status', 'newer statuses') : ''].filter(Boolean).join(', ')}
                        </Badge>
                      ) : (
                        <Badge tone="muted">Recorded already, as it is here</Badge>
                      )}
                    </span>
                  </span>
                </div>
                <div className="w-56 max-w-full">
                  <CategorySelect value={a.category} onChange={(v) => v && set(d.key, { record: { ...a, category: v } })} className="h-8 text-[13px]" ariaLabel={`Category of ${a.name}`} />
                </div>
              </div>
              <TableScroll label="Scheduled payments" className="mt-2">
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <th className={tableClasses.th}>Date</th>
                      <th className={tableClasses.th}>Payment</th>
                      <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Its document says</th>
                      <th className={cn(tableClasses.th, 'text-right')}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.payments.map((p, i) => {
                      const e = explained.get(i);
                      return (
                        <tr key={i}>
                          <td className={cn(tableClasses.td, 'whitespace-nowrap')}>{formatDate(p.due)}</td>
                          <td className={cn(tableClasses.td, 'text-[13px]')}>
                            {p.label ?? `Payment ${i + 1}`}
                            {/* On a phone what its document says goes under the payment, so the amount fits. */}
                            {p.status && <div className="text-xs text-ink-3 sm:hidden">{PAYMENT_STATUS_WORDS[p.status]}</div>}
                            {e && (
                              <div className="text-xs text-good-ink">
                                {toYou ? 'Received' : 'Paid'} {formatDate(e.date)} · {accountName(e.accountId)}
                              </div>
                            )}
                          </td>
                          <td className={cn(tableClasses.td, 'hidden text-[13px] text-ink-2 sm:table-cell')}>{p.status ? PAYMENT_STATUS_WORDS[p.status] : ''}</td>
                          <td className={cn(tableClasses.td, tableClasses.num)}>
                            <Money value={p.amount} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableScroll>
              {a.details.length > 0 && (
                <details className="mt-2 text-[13px]">
                  <summary className="cursor-pointer text-ink-3 hover:text-ink-2">What else it says</summary>
                  <dl className="mt-1.5 grid gap-x-3 gap-y-0.5 sm:grid-cols-[auto_minmax(0,1fr)]">
                    {a.details.map((x, i) => (
                      <Fragment key={i}>
                        <dt className="text-ink-3">{x.label}</dt>
                        <dd className="text-ink-2">
                          <PrivateText>{x.value}</PrivateText>
                        </dd>
                      </Fragment>
                    ))}
                  </dl>
                </details>
              )}
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/** HMRC's records on this document: payments, codes, job details, events, settlements, NI years, forecasts. */
export function HmrcEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
  if (!draft.hmrc?.length) return null;
  const set = (key: string, include: boolean) => onChange((d) => ({ ...d, hmrc: (d.hmrc ?? []).map((h) => (h.key === key ? { ...h, include } : h)) }));
  return (
    <Card title="HMRC’s records" description="What HMRC’s pages show, kept as HMRC’s own record: each payment an employer reported, tax codes, job details and events, a year settled, your National Insurance record and State Pension forecast." padded={false}>
      {/* On a phone the date goes under what it is, and long names wrap, so the table fits. */}
      <TableScroll label="HMRC’s records">
        <table className={tableClasses.table}>
          <thead>
            <tr>
              <th className={tableClasses.th}>
                <span className="sr-only">Record it</span>
              </th>
              <th className={tableClasses.th}>What</th>
              <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>Date</th>
              <th className={tableClasses.th}>Says</th>
              <th className={cn(tableClasses.th, 'text-right')}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {draft.hmrc.map((h) => {
              const d = describeHmrc(h.record);
              return (
                <tr key={h.key}>
                  <td className={tableClasses.td}>
                    <Checkbox checked={h.include} onChange={(v) => set(h.key, v)} ariaLabel={`Record ${d.what}, ${formatDate(d.date)}`} />
                  </td>
                  <td className={cn(tableClasses.td, 'sm:whitespace-nowrap')}>
                    {d.what}
                    <div className="text-xs whitespace-nowrap text-ink-3 sm:hidden">{formatDate(d.date)}</div>
                    {h.duplicateOf && (
                      <div>
                        <span className="text-xs text-ink-3">already stored</span>
                      </div>
                    )}
                  </td>
                  <td className={cn(tableClasses.td, 'hidden whitespace-nowrap sm:table-cell')}>{formatDate(d.date)}</td>
                  <td className={cn(tableClasses.td, 'text-[13px] [overflow-wrap:anywhere]')}>
                    <Identifiers>{d.detail}</Identifiers>
                  </td>
                  <td className={cn(tableClasses.td, tableClasses.num)}>{d.amount !== undefined ? <Money value={d.amount} /> : ''}</td>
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

