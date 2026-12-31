import { Trash2 } from 'lucide-react';
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import type { TaxDocSource, TaxDocumentsResponse } from '../../../shared/api';
import { notCountedText, type WithNotCounted } from '../../../shared/not-counted';
import { formatDate } from '../../../shared/dates';
import { FIGURE_KINDS } from '../../../shared/enums';
import type { Figure } from '../../../shared/schema';
import { figureTaxYear } from '../../../shared/tax-figures';
import { FigureOverlap } from '../../components/FigureOverlap';
import { AmountInput, Button, Callout, Card, Field, Input, LoadState, Money, Select, StaleNote, tableClasses, TableScroll, useToast } from '../../components/ui';
import { taxFigureErrorsOf, taxFigureOf } from '../../lib/amount-forms';
import { api, useApi, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn } from '../../lib/format';
import { JobLine } from '../../components/JobIds';
import { PrivateText } from '../../components/Private';

/** How a source of a job's figure is named on the page. */
function sourceName(s: TaxDocSource): string {
  const name =
    s.label === 'P60'
      ? 'P60'
      : s.kind === 'yours'
        ? 'Your figure'
        : s.hmrcRecords
          ? `HMRC’s record of ${s.hmrcRecords} payment${s.hmrcRecords === 1 ? '' : 's'}, ${s.label.replace(/^HMRC /, '')}`
          : s.label === 'the whole year'
            ? 'For the whole year'
            : s.label.charAt(0).toUpperCase() + s.label.slice(1);
  return `${name}${s.final && s.kind !== 'year' && s.kind !== 'yours' ? ' (the job has ended)' : ''}`;
}

function SourceDoc({ s }: { s: TaxDocSource }) {
  if (!s.importId) return null;
  return (
    <Link to={`/import/${s.importId}`} className="text-ink-3 hover:underline">
      {s.fileName ?? 'the document'}
    </Link>
  );
}

/** Settings → Tax documents: a tax year's figures by job, each value with the source that counts and the others. */
export function TaxDocuments() {
  const toast = useToast();
  const { data } = useAppData();
  const [year, setYear] = useState('');
  const docs = useApi<TaxDocumentsResponse>(['tax-documents', year], `/tax-documents${year ? `?taxYear=${encodeURIComponent(year)}` : ''}`);
  const figures = useApi<Figure[]>(['figures'], '/figures');
  const [kind, setKind] = useState<Figure['kind']>('gross_pay');
  const [label, setLabel] = useState('');
  const [amount, setAmount] = useState('');
  /** The year typed for a figure; until then, the year on screen. */
  const [typedYear, setTypedYear] = useState<string | null>(null);
  const ty = typedYear ?? docs.data?.taxYear.label ?? '';
  const [payer, setPayer] = useState('');
  const [accountId, setAccountId] = useState('');
  const typed = taxFigureOf({ amount, taxYear: ty });
  const wrong = taxFigureErrorsOf({ amount, taxYear: ty });
  const add = useApiMutation(
    (figure: { amount: number; taxYear: string }) => api('/figures', { body: { kind, label: label || kind.replace(/_/g, ' '), ...figure, ...(payer ? { payer } : {}), ...(accountId ? { accountId } : {}) } }),
    {
      onSuccess: () => {
        toast({ tone: 'good', text: 'Figure added' });
        setAmount('');
        setLabel('');
      },
    },
  );
  const del = useApiMutation((id: string) => api(`/figures/${id}`, { method: 'DELETE' }));
  const d = docs.data;
  const yearFigures = (figures.data ?? []).filter((f) => d && figureTaxYear(f) === d.taxYear.label);
  const accountName = (id: string | undefined) => (id ? (data.accounts.find((a) => a.id === id)?.name ?? id) : undefined);
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-[13px] text-ink-2">Compare each job’s pay, tax and NI across documents and see which source counts.</p>
        {d && (
          <Select value={d.taxYear.label} onChange={(e) => setYear(e.target.value)} className="w-auto" aria-label="Tax year">
            {d.years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        )}
      </div>
      <StaleNote query={docs} />
      {!d ? (
        <LoadState query={docs} what="your tax documents" />
      ) : (
        <>
          {d.jobs.map((job) => (
            <Card
              key={job.key}
              title={job.employer || 'An employer'}
              description={<JobLine job={{ ...job, dates: [job.startedOn && `started ${formatDate(job.startedOn)}`, job.endedOn && `ended ${formatDate(job.endedOn)}`] }} />}
              padded={false}
            >
              <TableScroll label={`${job.employer || 'An employer'}: figures for the year`} className="border-t border-line">
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <th className={tableClasses.th}>What</th>
                      <th className={tableClasses.th}>Counts, and other sources</th>
                      <th className={cn(tableClasses.th, 'hidden text-right sm:table-cell')}>Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {job.values.map((v) => (
                      <tr key={`${v.kind}:${v.label}`}>
                        <td className={cn(tableClasses.td, 'align-top sm:whitespace-nowrap')}>
                          {v.label}
                          {/* On a phone the amount goes under what it is. */}
                          <div className="mt-0.5 font-medium sm:hidden">
                            <Money value={v.chosen.amount} className="tabular" />
                          </div>
                        </td>
                        <td className={cn(tableClasses.td, 'align-top')}>
                          <div>
                            {sourceName(v.chosen)} <SourceDoc s={v.chosen} />
                          </div>
                          {v.others.map((o, i) => (
                            <div key={i} className="text-[12px] text-ink-3">
                              Also: {sourceName(o)}, <Money value={o.amount} className="tabular" /> <SourceDoc s={o} />
                            </div>
                          ))}
                        </td>
                        <td className={cn(tableClasses.td, tableClasses.num, 'hidden align-top sm:table-cell')}>
                          <Money value={v.chosen.amount} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              {(job.payslips.length > 0 || job.hmrcPayments > 0) && (
                <div className="flex flex-col gap-1 border-t border-line px-5 py-3 text-[13px] text-ink-2">
                  {job.payslips.length > 0 && (
                    <div>
                      <span className="font-medium text-ink">
                        {job.payslips.length} payslip{job.payslips.length === 1 ? '' : 's'}
                      </span>
                      {job.payslips.some((p) => p.id) && <span className="text-ink-3"> ({job.payslips.filter((p) => p.id).length} kept in full)</span>}:{' '}
                      {job.payslips.map((p, i) => (
                        <span key={i}>
                          {i > 0 && ', '}
                          {p.importId ? (
                            <Link to={`/import/${p.importId}`} className="hover:underline">
                              {p.period ?? formatDate(p.payDate)}
                            </Link>
                          ) : (
                            (p.period ?? formatDate(p.payDate))
                          )}
                          {p.taxCode && <span className="text-ink-3"> ({p.taxCode})</span>}
                        </span>
                      ))}
                    </div>
                  )}
                  {job.hmrcPayments > 0 && (
                    <div>
                      HMRC’s record of {job.hmrcPayments} payment{job.hmrcPayments === 1 ? '' : 's'} this year. <Link to="/tax/pay" className="text-accent hover:underline">Pay tab</Link>
                    </div>
                  )}
                </div>
              )}
            </Card>
          ))}
          <FigureOverlap warning={d.overlapWarning} />
          {d.other.length > 0 && (
            <Card title="Other tax figures" description="Interest, dividends, pension statements and the rest, as their documents give them." padded={false}>
              <TableScroll label="Other tax figures" className="border-t border-line">
                <table className={tableClasses.table}>
                  <tbody>
                    {d.other.map((group) => (
                      <Fragment key={group.kind}>
                        <tr className="bg-panel-2">
                          <td className={cn(tableClasses.td, 'font-medium')}>
                            {group.label}
                            {((group as WithNotCounted).notCounted ?? []).map((n) => (
                              <div key={n.currency} className="text-xs font-normal text-warn-ink">{notCountedText(n)}</div>
                            ))}
                          </td>
                          <td className={cn(tableClasses.td, 'hidden sm:table-cell')} />
                          <td className={cn(tableClasses.td, tableClasses.num, 'font-medium')}>
                            <Money value={group.total} />
                          </td>
                          <td className={tableClasses.td} />
                        </tr>
                        {group.figures.map((f) => (
                          <tr key={f.id}>
                            <td className={tableClasses.td}>
                              {f.label}
                              {(f.payer ?? accountName(f.accountId)) && <div className="text-[12px] text-ink-3">{f.payer ?? accountName(f.accountId)}</div>}
                              {f.notInTotal && <div className="text-[12px] text-warn-ink"><PrivateText>{f.notInTotal}</PrivateText></div>}
                            </td>
                            <td className={cn(tableClasses.td, 'hidden text-[13px] text-ink-3 sm:table-cell')}>
                              {f.importId ? (
                                <Link to={`/import/${f.importId}`} className="hover:underline">
                                  {f.fileName ?? 'the document'}
                                </Link>
                              ) : (
                                'your figure'
                              )}
                            </td>
                            <td className={cn(tableClasses.td, tableClasses.num)}>
                              <Money value={f.amount} currency={(f as { currency?: string }).currency ?? 'GBP'} />
                            </td>
                            <td className={cn(tableClasses.td, 'text-right')}>
                              <button className="text-ink-3 hover:text-bad-ink" aria-label="Delete figure" onClick={() => confirm('Delete this figure?') && del.mutate(f.id)}>
                                <Trash2 className="size-4" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </Card>
          )}
          {!d.jobs.length && !d.other.length && <Card><div className="text-[13px] text-ink-3">No tax figures for {d.taxYear.label} yet.</div></Card>}
          <LoadState query={figures} what="every figure stored for the year" compact />
          {yearFigures.length > 0 && (
            <details className="rounded-xl border border-line bg-panel">
              <summary className="cursor-pointer px-5 py-3 text-[13px] font-medium text-ink-2">Every figure stored for {d.taxYear.label} ({yearFigures.length})</summary>
              <TableScroll label={`Every figure stored for ${d.taxYear.label}`} className="border-t border-line">
                <table className={tableClasses.table}>
                  <tbody>
                    {yearFigures.map((f) => (
                      <tr key={f.id}>
                        <td className={tableClasses.td}>
                          {f.label}
                          <div className="text-[12px] text-ink-3">
                            {f.kind.replace(/_/g, ' ')}
                            {f.periodEnd ? ` · ${formatDate(f.periodEnd)}` : ''}
                            <span className="sm:hidden">{(f.payer ?? accountName(f.accountId)) ? ` · ${f.payer ?? accountName(f.accountId)}` : ''}</span>
                          </div>
                        </td>
                        <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>{f.payer ?? accountName(f.accountId) ?? '—'}</td>
                        <td className={cn(tableClasses.td, tableClasses.num)}>
                          <Money value={f.amount} />
                        </td>
                        <td className={cn(tableClasses.td, 'text-right')}>
                          <button className="text-ink-3 hover:text-bad-ink" aria-label="Delete figure" onClick={() => confirm('Delete this figure?') && del.mutate(f.id)}>
                            <Trash2 className="size-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            </details>
          )}
        </>
      )}
      <Card title="Add a figure by hand" description="Enter a paper P60 or interest statement here, or upload it for automatic extraction.">
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="What">
            <Select value={kind} onChange={(e) => setKind(e.target.value as Figure['kind'])}>
              {FIGURE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k.replace(/_/g, ' ')}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Label as on the document">
            <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Pay" />
          </Field>
          <Field label="Amount" error={wrong.amount}>
            <AmountInput value={amount} onText={setAmount} />
          </Field>
          <Field label="Tax year" error={wrong.taxYear}>
            <Input value={ty} onChange={(e) => setTypedYear(e.target.value)} placeholder="2025/26" />
          </Field>
          <Field label="Payer (employer, bank…)">
            <Input value={payer} onChange={(e) => setPayer(e.target.value)} />
          </Field>
          <Field label="Account (optional)">
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">—</option>
              {data.accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {add.error && <Callout tone="bad" className="mt-3">{add.error.message}</Callout>}
        <div className="mt-4 flex justify-end">
          <Button variant="primary" loading={add.isPending} disabled={!typed} onClick={() => typed && add.mutate(typed)}>
            Add figure
          </Button>
        </div>
      </Card>
    </div>
  );
}
