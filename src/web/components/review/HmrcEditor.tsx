// What one of HMRC's pages records, to check before its import is committed. Loaded only for a document
// with such records (components/LazyPart.tsx, from pages/Review.tsx).

import type { Draft, ExtractedHmrc } from '../../../shared/schema';
import { cn, formatDate, money } from '../../lib/format';
import { PrivateText } from '../Private';
import { Card, Checkbox, Money, TableScroll, tableClasses } from '../ui';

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

/** HMRC's records on this document: payments, codes, job details, events, settlements, NI years, forecasts. */
export default function HmrcEditor({ draft, onChange }: { draft: Draft; onChange: (change: (d: Draft) => Draft) => void }) {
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
