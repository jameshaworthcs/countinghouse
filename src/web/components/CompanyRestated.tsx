// What a prior-period adjustment did to a period's accounts (docs/FORMULAS.md §22, "Prior-period
// adjustments"): the period before as first stated and as restated, the reserves it opened with, and the
// journals that did it. The earlier period's own accounts, and what was filed for it, stay as they were.

import type { ReactNode } from 'react';
import type { CompanyAccountsResponse } from '../../shared/api';
import { formatDate, formatSpan } from '../../shared/dates';
import { cn } from '../lib/format';
import { Pence, Pounds } from './CompanyMoney';
import { PrivateText } from './Private';
import { Badge, Card, TableScroll, tableClasses } from './ui';

export function RestatedCard({ view }: { view: CompanyAccountsResponse }) {
  const c = view.comparative;
  if (!c?.restated) return null;
  const was = new Map((c.before?.lines ?? []).map((l) => [l.line, l.whole]));
  const lines = view.balanceSheet.lines.filter((l) => l.prior !== undefined && was.has(l.line) && was.get(l.line) !== l.prior);
  const profit = c.before?.profit !== undefined && view.profitAndLoss.prior ? { before: c.before.profit, after: view.profitAndLoss.prior.profit } : undefined;
  const adjusted = view.priorPeriodAdjustments;
  const row = (label: string, before: ReactNode, after: ReactNode) => (
    <tr key={label}>
      <th scope="row" className={cn(tableClasses.td, 'text-left font-normal')}>
        {label}
      </th>
      <td className={cn(tableClasses.td, tableClasses.num)}>{before}</td>
      <td className={cn(tableClasses.td, tableClasses.num, 'font-medium')}>{after}</td>
    </tr>
  );
  return (
    <Card
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          The period before <Badge tone="warn">Restated</Badge>
        </span>
      }
      description={`An error in an earlier period was corrected in this one, so the figures for ${formatSpan(c.start, c.end)} shown beside these differ from those first stated. Those accounts, and what was filed for them, stay as they were.`}
      padded={false}
    >
      <TableScroll label="The period before, as first stated and restated">
        <table className={tableClasses.table} aria-label="The period before, as first stated and restated">
          <thead>
            <tr>
              <th className={tableClasses.th}>What changed</th>
              <th className={cn(tableClasses.th, tableClasses.num)}>As first stated</th>
              <th className={cn(tableClasses.th, tableClasses.num)}>Restated</th>
            </tr>
          </thead>
          <tbody>
            {profit && profit.before !== profit.after && row('Profit or loss for the period', <Pence value={profit.before} />, <Pence value={profit.after} />)}
            {lines.map((l) => row(`${l.line}. ${l.label}`, <Pounds value={was.get(l.line)!} />, <Pounds value={l.prior!} />))}
            {adjusted && row('Profit and loss reserve at the start of this period', <Pence value={adjusted.openingReserves.original} />, <Pence value={adjusted.openingReserves.restated} />)}
          </tbody>
        </table>
      </TableScroll>
      {adjusted && (
        <ul className="flex flex-col gap-3 px-5 py-4 text-[13px] text-ink-2">
          {adjusted.journals.map((j) => (
            <li key={j.journalId}>
              <div className="text-ink">
                {formatDate(j.date)} · <PrivateText>{j.memo}</PrivateText>
              </div>
              <div className="mt-0.5 max-w-[75ch]">
                <PrivateText>{j.reason}</PrivateText>
                <span className="text-ink-3">
                  {' '}
                  · corrects the period to {formatDate(j.forPeriodId)} ·{' '}
                  {j.reserves === 0 ? (
                    'no effect on reserves'
                  ) : (
                    <>
                      reserves {j.reserves > 0 ? 'up' : 'down'} by <Pence value={Math.abs(j.reserves)} />
                    </>
                  )}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
