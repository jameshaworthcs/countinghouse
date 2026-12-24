// A payslip read in full, to check before its import is committed. Loaded only for a document with one
// (components/LazyPart.tsx, from pages/Review.tsx).

import { Fragment, type ReactNode } from 'react';
import type { Draft, PayslipLine, PayslipYtdKey } from '../../../shared/schema';
import { formatDate, formatMonth } from '../../lib/format';
import { Card, Checkbox, Money } from '../ui';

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
export default function PayslipEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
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
