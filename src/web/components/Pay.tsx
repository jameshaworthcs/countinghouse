// Tax year → Pay: each employer's payslips month by month, what reached the bank, and pay seen with no
// payslip (docs/FORMULAS.md §17).

import { Fragment, useCallback, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { EarnedPayroll, EarnedPeriod, ExpectedPay, PayEmployer, PayMonth, PayResponse } from '../../shared/api';
import { formatMonth } from '../../shared/dates';
import type { Profile } from '../../shared/schema';
import { api, useApiMutation } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, formatDate, money } from '../lib/format';
import { useSort } from '../lib/sort';
import { OpenPayslip, PayslipPanel, QUIET, STATUS } from './PayslipPanel';
import { PayeReference, PayrollNumber } from './JobIds';
import { PrivateText, usePrivateTitle } from './Private';
import { Badge, Callout, Card, EmptyState, Money, Select, SortHeader, StatusBadge, TableScroll, tableClasses, useMediaQuery } from './ui';

const cell = (v: number | null) => (v === null ? <span className="text-ink-3">—</span> : <Money value={v} />);

const EARNED_STATUS: Record<EarnedPeriod['status'], { tone: 'good' | 'warn' | 'info' | 'pending'; label: string }> = {
  paid: { tone: 'good', label: 'Paid' },
  arrived: { tone: 'info', label: 'In the bank' },
  owed: { tone: 'pending', label: 'Owed' },
  late: { tone: 'warn', label: 'Late' },
};

const months = (ends: string[]) => ends.map((d) => formatMonth(d)).join(' and ');

/** Pay that came early as an advance the payslip takes back: each payment, under what reached the bank on the day. */
function Advanced({ list }: { list: PayMonth['advanced'] }) {
  if (!list?.length) return null;
  return (
    <>
      {list.map((a) => (
        <Link key={a.transactionId} to={`/transactions?accounts=${a.accountId}&period=custom&from=${a.date}&to=${a.date}`} className="block text-xs text-ink-3 hover:underline" title={`Paid early; the payslip takes it back (${a.label})`}>
          + <Money value={a.amount} /> advance, {formatDate(a.date)}
        </Link>
      ))}
    </>
  );
}

/** Owed pay expected on one payslip: when, and what the payroll should take from it (an estimate). */
function ExpectedNote({ x }: { x: ExpectedPay }) {
  const est = x.estimate;
  const when = x.month ? `with the ${formatMonth(x.month)} payslip${x.payDate ? `, about ${formatDate(x.payDate)}` : ''}` : 'when its payslip comes (how long after the work this payroll pays is not known yet)';
  const title =
    x.status === 'arrived'
      ? `${money(x.arrived!.amount)} arrived on ${formatDate(x.arrived!.date)} for the work in ${months(x.periods)}`
      : `${money(x.gross)} owed for the work in ${months(x.periods)}, expected ${when}`;
  return (
    <Callout tone={x.status === 'late' ? 'warn' : x.status === 'arrived' ? 'good' : 'neutral'} title={<PrivateText>{title}</PrivateText>}>
      {x.status === 'arrived' ? (
        <span>Import its payslip to check it against the <Money value={x.gross} /> earned{est.net !== null && <> (about <Money value={est.net} /> after the estimated deductions)</>}.</span>
      ) : (
        <span className="flex flex-col gap-1">
          {x.status === 'late' && <span>The pay day has passed and nothing from this payroll has reached your bank data since. Import the payslip, or the statement it went into.</span>}
          <span>
            <Badge tone="muted">Estimate</Badge>{' '}
            {est.net !== null ? (
              <>
                After deductions about <Money value={est.net} className="font-medium" />: tax <Money value={est.tax} />, NI <Money value={est.ni} />
                {est.pension !== null && (
                  <>
                    , pension <Money value={est.pension} />
                  </>
                )}
                . Tax code {est.basis}.
              </>
            ) : (
              <>
                {est.ni !== null && <>NI about <Money value={est.ni} />. </>}
                Take-home not estimated.
              </>
            )}
          </span>
          {x.apart && (x.apart.extraNi ?? 0) + (x.apart.extraTax ?? 0) > 0 && (
            <span>
              Paying {x.periods.length} months’ work at once takes about <Money value={(x.apart.extraNi ?? 0) + (x.apart.extraTax ?? 0)} /> more than paying each in a month of its own
              {x.apart.extraNi ? (
                <>
                  : <Money value={x.apart.extraNi} /> of NI, which is worked out pay period by pay period and never refunded
                </>
              ) : null}
              {x.apart.extraTax ? (
                <>
                  {x.apart.extraNi ? ', and ' : ': '}
                  <Money value={x.apart.extraTax} /> of tax, which a month-1 code settles only after the tax year ends (a P800 refund or Self Assessment)
                </>
              ) : null}
              .
            </span>
          )}
          {est.notes.map((n) => (
            <span key={n} className="text-ink-3">
              <PrivateText>{n}</PrivateText>
            </span>
          ))}
        </span>
      )}
    </Callout>
  );
}

/** How long after the work this payroll pays a timesheet: learned, or what you say (kept with its job). */
function LagSelect({ payroll, lag, employmentId }: { payroll: string; lag: EarnedPayroll['lag']; employmentId?: string | undefined }) {
  const { data } = useAppData();
  const save = useApiMutation((v: string) => {
    if (employmentId) return api(`/employments/${employmentId}`, { method: 'PUT', body: { payLagMonths: v === '' ? null : Number(v) } });
    const others = (data.profile.employers ?? []).filter((e) => e.name !== payroll);
    const employers = v === '' ? others : [...others, { name: payroll, payLagMonths: Number(v) }];
    const profile: Profile = { ...data.profile, ...(employers.length ? { employers } : {}) };
    if (!employers.length) delete profile.employers;
    return api('/profile', { method: 'PUT', body: profile as unknown as Record<string, unknown> });
  });
  const say = (n: number) => (n === 0 ? 'the same month' : `${n} month${n === 1 ? '' : 's'} later`);
  return (
    <label className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-1.5">
      <span>Pays the work</span>
      <Select value={lag.source === 'yours' ? String(lag.months) : ''} onChange={(e) => save.mutate(e.target.value)} className="h-7 w-auto text-xs" aria-label="When this payroll pays timesheet work">
        <option value="">{lag.source === 'learned' && lag.months !== null ? `${say(lag.months)} (learned from payslips)` : 'Not known yet'}</option>
        {[0, 1, 2, 3].map((n) => (
          <option key={n} value={String(n)}>
            {say(n)}
          </option>
        ))}
      </Select>
    </label>
  );
}

/** Which payroll pays a timesheet: the employer as its payslips name it. */
function LinkSelect({ timesheet, payroll, choices }: { timesheet: { payer: string; role?: string }; payroll: string; choices: string[] }) {
  const link = useApiMutation((paidBy: string) => api('/earned/link', { body: { payer: timesheet.payer, ...(timesheet.role ? { role: timesheet.role } : {}), paidBy: paidBy || null } }));
  return (
    <label className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-1.5">
      <span>
        {[timesheet.payer, timesheet.role].filter(Boolean).join(', ')} is paid through
      </span>
      <Select value={payroll === timesheet.payer ? '' : payroll} onChange={(e) => link.mutate(e.target.value)} className="h-7 w-auto text-xs" aria-label="Payroll that pays this timesheet">
        <option value="">{timesheet.payer}, its own name</option>
        {[...new Set([...choices, payroll])]
          .filter((c) => c !== timesheet.payer)
          .map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
      </Select>
    </label>
  );
}

/** Timesheet work this payroll pays: each period, the payslip that paid it, and what is owed. */
function EarnedSection({ w, choices, months, onOpen }: { w: EarnedPayroll; choices: string[]; months: PayMonth[]; onOpen: (key: string) => void }) {
  const hide = usePrivateTitle();
  const sheets = [...new Map(w.periods.map((p) => [`${p.payer}|${p.role ?? ''}`, { payer: p.payer, ...(p.role ? { role: p.role } : {}) }])).values()];
  return (
    <div className="border-t border-line">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 pt-3 text-[13px] text-ink-2">
        <span className="font-medium text-ink">Timesheet work</span>
        <span className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
          {sheets.map((t) => (
            <LinkSelect key={`${t.payer}|${t.role ?? ''}`} timesheet={t} payroll={w.payroll} choices={choices} />
          ))}
          <LagSelect payroll={w.payroll} lag={w.lag} employmentId={w.employmentId} />
        </span>
      </div>
      {w.periods.length > 0 && (
        <TableScroll label="Timesheet work">
          <table className={tableClasses.table}>
            <thead>
              <tr>
                <th className={tableClasses.th}>Work in</th>
                <th className={cn(tableClasses.th, 'hidden text-right sm:table-cell')}>Days</th>
                <th className={cn(tableClasses.th, 'text-right')}>Earned</th>
                <th className={tableClasses.th}>Paid on</th>
                <th className={cn(tableClasses.th, 'text-right')}>Into your bank</th>
                <th className={cn(tableClasses.th, 'relative')}><span className="sr-only">Status</span></th>
              </tr>
            </thead>
            <tbody>
              {w.periods.map((p) => {
                const s = EARNED_STATUS[p.status];
                return (
                  <tr key={p.figureId}>
                    <td className={cn(tableClasses.td, 'whitespace-nowrap')}>
                      {formatMonth(p.periodEnd)}
                      {p.role && <div className="text-xs text-ink-3">{p.role}</div>}
                    </td>
                    <td className={cn(tableClasses.td, 'hidden text-right whitespace-nowrap sm:table-cell')}>
                      {p.daysWorked !== undefined ? p.daysWorked : p.hoursWorked !== undefined ? `${p.hoursWorked} h` : '—'}
                      {p.holidayDays ? <div className="text-xs text-ink-3">+{p.holidayDays} holiday</div> : null}
                    </td>
                    <td className={cn(tableClasses.td, 'text-right')}>
                      <Money value={p.amount} />
                    </td>
                    <td className={cn(tableClasses.td, 'whitespace-nowrap')}>
                      {p.payslip ? (
                        <>
                          {(() => {
                            const label = p.payslip.periodEnd ? `${formatMonth(p.payslip.periodEnd)} payslip` : 'A payslip';
                            const slip = months.find((m) => m.figureIds.some((id) => p.payslip!.figureIds.includes(id)));
                            return slip ? (
                              <OpenPayslip m={slip} onOpen={onOpen}>
                                {label}
                              </OpenPayslip>
                            ) : (
                              label
                            );
                          })()}
                          {p.payslip.periods > 1 && <div className="text-xs text-ink-3">with {p.payslip.periods - 1} other month{p.payslip.periods > 2 ? 's' : ''}</div>}
                        </>
                      ) : p.expected?.month ? (
                        <span className="text-ink-3">expected {formatMonth(p.expected.month)}</span>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                    </td>
                    <td className={cn(tableClasses.td, 'text-right')}>
                      {p.paidIn ? (
                        <Link to={`/transactions?accounts=${p.paidIn.accountId}&period=custom&from=${p.paidIn.date}&to=${p.paidIn.date}`} className="hover:underline">
                          <Money value={p.paidIn.amount} />
                          <div className="text-xs text-ink-3">{formatDate(p.paidIn.date)}</div>
                        </Link>
                      ) : (
                        <span className="text-ink-3">—</span>
                      )}
                      <Advanced list={p.advanced} />
                    </td>
                    <td className={cn(tableClasses.td, 'whitespace-nowrap')} title={hide(p.note)}>
                      <StatusBadge status={s.tone}>{s.label}</StatusBadge>
                      {p.note && (
                        <div className="mt-0.5 text-xs text-ink-3">
                          <PrivateText>{p.note}</PrivateText>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}
      {w.expected.length > 0 && (
        <div className="flex flex-col gap-2 px-5 pb-4">
          {w.expected.map((x) => (
            <ExpectedNote key={x.figureIds.join()} x={x} />
          ))}
        </div>
      )}
    </div>
  );
}

/** What HMRC and the job's documents say of it: its PAYE reference, payroll number, dates and the codes HMRC issued. */
function JobFacts({ e }: { e: PayEmployer }) {
  const code = (c: NonNullable<PayEmployer['codes']>[number]) => `${c.code}${c.cumulative ? '' : ' M1'} from ${formatDate(c.date)}`;
  const facts: ReactNode[] = [
    e.payeReference && <PayeReference value={e.payeReference} />,
    e.payrollNumbers?.length ? <PayrollNumber value={e.payrollNumbers} /> : null,
    e.startedOn && `started ${formatDate(e.startedOn)}`,
    e.endedOn && `ended ${formatDate(e.endedOn)}`,
    e.codes?.length ? `tax code${e.codes.length === 1 ? '' : 's'} ${e.codes.map(code).join(', ')}` : null,
  ].filter(Boolean);
  return facts.map((f, i) => (
    <Fragment key={i}>
      {' · '}
      {f}
    </Fragment>
  ));
}

/** A month's payslip facts in a line: its tax code and NI letter, and what the employer paid on top. */
function payslipFacts(m: PayMonth): string {
  const costs = [m.employerCosts?.pension ? `pension ${money(m.employerCosts.pension)}` : '', m.employerCosts?.ni ? `NI ${money(m.employerCosts.ni)}` : ''].filter(Boolean);
  return [m.taxCode ? `code ${m.taxCode}` : '', m.niLetter ? `NI letter ${m.niLetter}` : '', costs.length ? `employer ${costs.join(', ')}` : ''].filter(Boolean).join(' · ');
}

/** Say a payslip's pay is owed to you (it will be paid), or take that back. */
function OwedToggle({ employmentId, m }: { employmentId: string; m: PayMonth }) {
  const mark = useApiMutation(() => api(`/employments/${employmentId}/owed`, { method: 'POST', body: { periodEnd: m.periodEnd } }));
  const unmark = useApiMutation(() => api(`/employments/${employmentId}/owed/${m.periodEnd}`, { method: 'DELETE' }));
  if (!m.periodEnd || (m.status !== 'owed' && m.status !== 'not-seen')) return null;
  // Owed by what you told the app: changed where you told it.
  if (m.status === 'owed' && m.owed?.contextId)
    return (
      <Link to="/assumptions#about" className="mt-0.5 block text-xs text-accent hover:underline" title="You told the app this pay had not arrived">
        What you told the app
      </Link>
    );
  const owed = m.status === 'owed';
  return (
    <button
      className="mt-0.5 block text-xs text-accent hover:underline disabled:opacity-50"
      disabled={mark.isPending || unmark.isPending}
      title={owed ? 'It is not owed after all' : 'Your employer has not paid it yet and will: count it as owed to you'}
      onClick={() => (owed ? unmark.mutate(undefined) : mark.mutate(undefined))}
    >
      {owed ? 'Not owed' : 'Owed to me'}
    </button>
  );
}

/** Which month a payslip is for, opening it when there is one, with its pay day, HMRC's record of it and its codes. */
function MonthName({ m, onOpen }: { m: PayMonth; onOpen: (key: string) => void }) {
  const facts = payslipFacts(m);
  return (
    <>
      {m.figureIds.length > 0 ? (
        <OpenPayslip m={m} onOpen={onOpen}>
          {m.periodEnd ? formatMonth(m.periodEnd) : formatDate(m.payDate!)}
        </OpenPayslip>
      ) : m.periodEnd ? (
        formatMonth(m.periodEnd)
      ) : (
        <span className="text-ink-3">No payslip</span>
      )}
      {m.payDate && <div className="text-xs text-ink-3">{m.paidIn ? `arrived ${formatDate(m.paidIn.date)}` : `pay date ${formatDate(m.payDate)}`}</div>}
      {m.hmrc && (
        <div className="text-xs text-ink-3" title="What the employer reported to HMRC for this pay date">
          HMRC: <Money value={m.hmrc.taxablePay} /> taxable, <Money value={m.hmrc.tax} /> tax
        </div>
      )}
      {facts && (
        <div className="text-xs text-ink-3" title="From the payslip: its tax code, National Insurance letter, and what the employer paid on top">
          <PrivateText>{facts}</PrivateText>
        </div>
      )}
    </>
  );
}

/** Whether its pay arrived, and what needs a look. */
function MonthStatus({ m, employmentId }: { m: PayMonth; employmentId?: string | undefined }) {
  const s = STATUS[m.status];
  return (
    <>
      {s ? <StatusBadge status={s.tone}>{s.label}</StatusBadge> : <span className="text-xs text-ink-3">{m.status === 'no-payslip' && !m.paidIn && m.hmrc ? 'HMRC’s record' : QUIET[m.status]}</span>}
      {m.check && (
        <div className="mt-0.5">
          <StatusBadge status="warn">Tax check</StatusBadge>
        </div>
      )}
      {employmentId && <OwedToggle employmentId={employmentId} m={m} />}
    </>
  );
}

function PaidIn({ m }: { m: PayMonth }) {
  return (
    <>
      {m.paidIn ? (
        <Link to={`/transactions?accounts=${m.paidIn.accountId}&period=custom&from=${m.paidIn.date}&to=${m.paidIn.date}`} className="hover:underline">
          <Money value={m.paidIn.amount} />
        </Link>
      ) : (
        <span className="text-ink-3">—</span>
      )}
      <Advanced list={m.advanced} />
    </>
  );
}

/** A figure with its name, in the phone's list: nothing for one the payslip does not have. */
function Named({ label, value }: { label: string; value: number | null }) {
  if (value === null) return null;
  return (
    <span className="whitespace-nowrap">
      {label} <Money value={value} />
    </span>
  );
}

/** A year's payslips on a phone: the month and what it paid, then what came off it. */
function MonthList({ months, totals, employmentId, onOpen }: { months: readonly PayMonth[]; totals: PayEmployer['totals']; employmentId?: string | undefined; onOpen: (key: string) => void }) {
  const row = (key: string, name: ReactNode, net: ReactNode, x: Pick<PayMonth, 'gross' | 'tax' | 'ni' | 'pension' | 'studentLoan'>, status?: ReactNode) => (
    <li key={key} className="px-5 py-3">
      <div className="flex items-start justify-between gap-3 text-sm">
        <div className="min-w-0 font-medium">{name}</div>
        <div className="shrink-0 text-right">
          <div className="font-medium">{net}</div>
          {status}
        </div>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-3">
        <Named label="Gross" value={x.gross} />
        <Named label="Tax" value={x.tax} />
        <Named label="NI" value={x.ni} />
        <Named label="Pension" value={x.pension} />
        <Named label="Student loan" value={x.studentLoan} />
      </div>
    </li>
  );
  return (
    <ul className="divide-y divide-line border-t border-line">
      {months.map((m, i) => row(`${m.periodEnd ?? m.payDate}-${i}`, <MonthName m={m} onOpen={onOpen} />, m.paidIn || m.advanced?.length ? <PaidIn m={m} /> : cell(m.expectedNet), m, <MonthStatus m={m} employmentId={employmentId} />))}
      {row('total', 'Year so far, into your bank', cell(totals.paidIn), totals)}
    </ul>
  );
}

function EmployerCard({ e, choices, onOpen }: { e: PayEmployer; choices: string[]; onOpen: (key: string) => void }) {
  const payslips = e.months.filter((m) => m.status !== 'no-payslip').length;
  const t = e.totals;
  const hide = usePrivateTitle();
  // A phone has a list, two lines to a payslip: eight columns would hide most of it off the side.
  const phone = useMediaQuery('(max-width: 767px)');
  const { rows, sortProps } = useSort(e.months, {
    period: { value: (m) => m.periodEnd ?? m.payDate, first: 'desc' },
    gross: { value: (m) => m.gross },
    tax: { value: (m) => m.tax },
    ni: { value: (m) => m.ni },
    pension: { value: (m) => m.pension },
    studentLoan: { value: (m) => m.studentLoan },
    net: { value: (m) => m.expectedNet },
    paidIn: { value: (m) => m.paidIn?.amount },
  });
  return (
    <Card
      title={e.payer || 'Employer not named'}
      description={
        <>
          {payslips ? `${payslips} payslip${payslips === 1 ? '' : 's'}${e.months.length > payslips ? `, and ${e.months.length - payslips} payment${e.months.length - payslips === 1 ? '' : 's'} with no payslip` : ''}` : e.months.length ? 'Pay into your bank; no payslips for this year' : 'Timesheet work; no payslips for this year yet'}
          <JobFacts e={e} />
        </>
      }
      padded={false}
    >
      {e.months.length > 0 && phone && <MonthList months={rows} totals={t} employmentId={e.employmentId} onOpen={onOpen} />}
      {e.months.length > 0 && !phone && (
      <TableScroll label={`${e.payer || 'Employer'}: pay by month`} className="border-t border-line">
        <table className={tableClasses.table}>
          <thead>
            <tr>
              <SortHeader label="Period" sort={sortProps('period')} />
              <SortHeader label="Gross" sort={sortProps('gross')} numeric />
              <SortHeader label="Tax" sort={sortProps('tax')} numeric />
              <SortHeader label="NI" sort={sortProps('ni')} numeric />
              <SortHeader label="Pension" sort={sortProps('pension')} numeric />
              <SortHeader label="Student loan" sort={sortProps('studentLoan')} numeric />
              <SortHeader label="Net pay" sort={sortProps('net')} numeric title="The net pay the payslip prints, else its gross less the deductions read from it" />
              <SortHeader label="Into your bank" sort={sortProps('paidIn')} numeric />
              <th className={cn(tableClasses.th, 'relative')}><span className="sr-only">Status</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m, i) => (
              <tr key={`${m.periodEnd ?? m.payDate}-${i}`}>
                <td className={cn(tableClasses.td, 'whitespace-nowrap')}>
                  <MonthName m={m} onOpen={onOpen} />
                </td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.gross)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.tax)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.ni)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.pension)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.studentLoan)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>{cell(m.expectedNet)}</td>
                <td className={cn(tableClasses.td, 'text-right')}>
                  <PaidIn m={m} />
                </td>
                <td className={cn(tableClasses.td, 'whitespace-nowrap')} title={hide(m.note)}>
                  <MonthStatus m={m} employmentId={e.employmentId} />
                </td>
              </tr>
            ))}
            <tr className="font-medium">
              <td className={tableClasses.td}>Year so far</td>
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.gross)}</td>
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.tax)}</td>
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.ni)}</td>
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.pension)}</td>
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.studentLoan)}</td>
              <td className={tableClasses.td} />
              <td className={cn(tableClasses.td, 'text-right')}>{cell(t.paidIn)}</td>
              <td className={tableClasses.td} />
            </tr>
          </tbody>
        </table>
      </TableScroll>
      )}
      {e.earned && <EarnedSection w={e.earned} choices={choices} months={e.months} onOpen={onOpen} />}
      {(e.months.some((m) => m.note || m.check) || e.document || e.gaps?.length) && (
        <div className="flex flex-col gap-1 border-t border-line px-5 py-3 text-[13px] text-ink-2">
          {e.document && (
            <span>
              {e.document.title}
              {e.document.fileName && <span className="text-ink-3"> (<span className="sensitive">{e.document.fileName}</span>)</span>}: pay {cell(e.document.gross)}
              {e.document.tax !== null && <>, tax {cell(e.document.tax)}</>}
              {e.document.ni !== null && <>, NI {cell(e.document.ni)}</>}. <PrivateText>{e.document.note}</PrivateText>
            </span>
          )}
          {e.months
            .filter((m) => m.note)
            .map((m, i) => (
              <span key={i}>
                {m.periodEnd ? formatMonth(m.periodEnd) : formatDate(m.payDate!)}: <PrivateText>{m.note}</PrivateText>.
              </span>
            ))}
          {e.gaps?.map((g, i) => (
            <span key={`gap-${i}`} className="text-warn-ink">
              <Money value={g.amount} /> of pay is on payslips not imported: the year to date on the payslip of {formatDate(g.before)} shows it, {g.after ? `after the one of ${formatDate(g.after)}` : 'before it in the tax year'}.
            </span>
          ))}
          {e.months
            .filter((m) => m.check)
            .map((m, i) => (
              <span key={`check-${i}`} className="text-warn-ink">
                {m.periodEnd ? formatMonth(m.periodEnd) : formatDate(m.payDate!)}: <PrivateText>{m.check!.note}</PrivateText>.
              </span>
            ))}
        </div>
      )}
    </Card>
  );
}

export function PayView({ pay }: { pay: PayResponse }) {
  // The payslip open in the panel, in the address: Back closes it; stepping to another replaces it.
  const [search, setSearch] = useSearchParams();
  const open = search.get('payslip');
  const onOpen = useCallback(
    (key: string | null, step?: boolean) =>
      setSearch(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (key) next.set('payslip', key);
          else next.delete('payslip');
          return next;
        },
        { replace: Boolean(step) || !key, preventScrollReset: true },
      ),
    [setSearch],
  );
  if (!pay.employers.length) {
    return (
      <Card className="mt-5">
        <EmptyState title="No pay for this tax year">Import your payslips, or statements for the account your salary goes into.</EmptyState>
      </Card>
    );
  }
  const missing = pay.employers.flatMap((e) => e.months.filter((m) => m.status === 'not-seen').map((m) => ({ e, m })));
  return (
    <div className="mt-5 flex flex-col gap-5">
      {missing.length > 0 && (
        <Callout tone="warn" title={`${missing.length} payslip${missing.length === 1 ? '’s' : 's’'} pay not seen in your bank`}>
          {missing.map(({ e, m }) => `${e.payer} ${m.periodEnd ? formatMonth(m.periodEnd) : ''}`).join(', ')}. <PrivateText>{missing[0]!.m.note}</PrivateText>.
        </Callout>
      )}
      {pay.employers.map((e) => (
        <EmployerCard key={e.key} e={e} choices={pay.employers.filter((x) => x.months.some((m) => m.status !== 'no-payslip')).map((x) => x.payer)} onOpen={onOpen} />
      ))}
      <PayslipPanel pay={pay} open={open} onOpen={onOpen} />
      <p className="max-w-[75ch] text-[13px] text-ink-3">
        <PrivateText>{pay.notes.join(' ')}</PrivateText>
      </p>
    </div>
  );
}
