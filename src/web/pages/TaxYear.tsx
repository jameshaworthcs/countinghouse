import { ChevronRight, CircleCheck, CircleDashed, Download, Printer, TriangleAlert } from 'lucide-react';
import { Fragment, lazy, Suspense, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import type { AllowanceLine, AllowancesResponse, ConfirmedNilView, MissingDaysView, PayResponse, SaItem, SelfAssessmentResponse, TaxBandEstimate } from '../../shared/api';
import { formatDate, formatSpan, today } from '../../shared/dates';
import type { SaStatus } from '../../shared/schema';
import { parseTaxYear, TAX_YEAR_PARAMS, taxYearOf } from '../../shared/uk';
import { Meter } from '../components/charts/bars';
import { CgtText, Day } from '../components/cgt/text';
import { CheckEverything } from '../components/CheckEverything';
import { FigureOverlap } from '../components/FigureOverlap';
import { InsightsPanel } from '../components/Intel';
import { PayView } from '../components/Pay';
import { TaxReturn } from '../components/TaxReturn';
import { Badge, Button, ButtonLink, Callout, Card, Checkbox, Holding, Input, KeyValue, Loading, Money, PageHeader, Select, StaleNote, StatusBadge, tableClasses, Tabs, useToast } from '../components/ui';
import { api, qs, useApi, useApiMutation } from '../lib/api';
import { useAppData, usePublicDemo } from '../lib/data';
import { bandLabel, cn, money } from '../lib/format';
import { carryNotes, datedNote, namedYear } from '../lib/tax-notes';
import { Dotted, PayeReference } from '../components/JobIds';
import { PrivateText, PublicFigure, usePrivateTitle } from '../components/Private';

const CgtPanel = lazy(() => import('../components/CgtPanel'));

function Lines({ lines }: { lines: AllowanceLine[] }) {
  const { accountName } = useAppData();
  if (!lines.length) return null;
  return (
    <details className="mt-2 text-[13px]">
      <summary className="cursor-pointer text-ink-3 hover:text-ink">What counts ({lines.length})</summary>
      <table className={cn(tableClasses.table, 'mt-1')}>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td className="py-1 pr-2 text-ink-2">
                {l.accountId ? (
                  <Link to={`/accounts/${l.accountId}`} className="hover:underline">
                    <PrivateText>{l.label || accountName(l.accountId)}</PrivateText>
                  </Link>
                ) : (
                  <PrivateText>{l.label}</PrivateText>
                )}
                <span className="ml-1.5 text-ink-3">{l.source === 'provider' ? '· reported by provider' : l.source === 'figure' ? '· from a document' : l.source === 'estimate' ? '· estimate' : ''}</span>
              </td>
              <td className="py-1 text-right">
                <Money value={l.amount} className="tabular" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function Notes({ notes, gains = false }: { notes: string[]; gains?: boolean }) {
  if (!notes.length) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1 text-xs text-ink-3">
      {notes.map((n) => (
        <li key={n} className="max-w-[75ch]">
          {gains ? <CgtText>{n}</CgtText> : <PrivateText rules>{n}</PrivateText>}
        </li>
      ))}
    </ul>
  );
}

/**
 * Says which accounts' data does not cover the tax year, so the figure above is a minimum: each
 * account's missing days (docs/FORMULAS.md §3, "Missing days"), and what settles them.
 */
function Incomplete({ what, note, missing }: { what: string; note: string | null; missing: MissingDaysView[] }) {
  if (!note) return null;
  const accounts = [...new Set(missing.map((m) => m.accountId))].map((id) => missing.filter((m) => m.accountId === id));
  const confirmable = missing.some((m) => m.evidence === 'adds-up');
  const opening = missing.some((m) => m.openingUnknown);
  return (
    <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-warn-soft px-2.5 py-2 text-[12px] text-ink-2">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warn-ink" aria-hidden />
      {accounts.length ? (
        <div className="min-w-0">
          <div>Not counted yet: {what} on days no document covers.</div>
          <ul className="mt-1 flex flex-col gap-0.5">
            {accounts.map((list) => (
              <li key={list[0]!.accountId}>
                <Link to={`/accounts/${list[0]!.accountId}`} className="font-medium text-ink hover:underline">
                  {list[0]!.name}
                </Link>
                :{' '}
                {list[0]!.noData
                  ? `no data at all, ${formatSpan(list[0]!.from, list[0]!.to)}`
                  : list.map((m) => `${formatSpan(m.from, m.to)}${m.openingUnknown ? ' (before its data starts)' : m.evidence === 'adds-up' ? ' (its balances add up)' : ''}`).join(', ')}
              </li>
            ))}
          </ul>
          <div className="mt-1 text-ink-3">
            Import statements for those days
            {confirmable && (
              <>
                , or confirm the ones whose balances add up in{' '}
                <Link to="/settings#health" className="text-accent hover:underline">
                  Data health
                </Link>
              </>
            )}
            {opening && <>; if an account opened after the year began, set its opening date on its page</>}.
          </div>
        </div>
      ) : (
        <span><PrivateText rules>{note}</PrivateText></span>
      )}
    </div>
  );
}

/**
 * Days counted as nil on your confirmation alone: you confirmed nothing is missing, and no balances
 * show it (an account with no data, or a valued one). Listed with your note, so the figure above
 * says what it rests on (docs/FORMULAS.md §3, "Missing days").
 */
function ConfirmedNil({ what, list }: { what: string; list: ConfirmedNilView[] }) {
  if (!list.length) return null;
  return (
    <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-panel-2 px-2.5 py-2 text-[12px] text-ink-2">
      <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-ink-3" aria-hidden />
      <div className="min-w-0">
        <div>Counted as no {what} on your confirmation alone: no document or balance shows these days.</div>
        <ul className="mt-1 flex flex-col gap-0.5">
          {list.map((c) => (
            <li key={`${c.accountId}-${c.from}`}>
              <Link to={`/accounts/${c.accountId}`} className="font-medium text-ink hover:underline">
                {c.name}
              </Link>
              : {formatSpan(c.from, c.to)}
              {c.note && <span className="text-ink-3"> · “<PrivateText>{c.note}</PrivateText>”</span>}
            </li>
          ))}
        </ul>
        <div className="mt-1 text-ink-3">
          If a document for those days turns up, withdraw the confirmation in{' '}
          <Link to="/settings#health" className="text-accent hover:underline">
            Data health
          </Link>{' '}
          and import it.
        </div>
      </div>
    </div>
  );
}

/** How the tax band was worked out: the year's income, the allowance and where the bands start. */
function TaxBandBreakdown({ t }: { t: TaxBandEstimate }) {
  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-[13px] font-medium text-ink">Your tax band: {bandLabel(t)}</div>
        <Badge tone="muted">{t.basis === 'documents' ? 'from your P60 and payslips' : t.basis === 'estimate' ? 'estimate' : 'minimum'}</Badge>
      </div>
      <p className="mt-1 text-xs text-ink-3">Worked out from the income in your data. It sets the Personal Savings Allowance.</p>
      <details className="mt-2 text-[13px]">
        <summary className="cursor-pointer text-ink-3 hover:text-ink">How it is worked out</summary>
        <table className={cn(tableClasses.table, 'mt-1')}>
          <tbody>
            {t.lines.map((l) => (
              <tr key={l.label}>
                <td className="py-1 pr-2 text-ink-2">{l.label}</td>
                <td className="py-1 text-right">
                  <Money value={l.amount} className="tabular" />
                </td>
              </tr>
            ))}
            <tr>
              <td className="py-1 pr-2 text-ink-2">Personal allowance</td>
              <td className="py-1 text-right">
                <Money value={t.personalAllowance} decimals={0} className="tabular" />
              </td>
            </tr>
            <tr>
              <td className="py-1 pr-2 font-medium text-ink">Taxable income</td>
              <td className="py-1 text-right font-medium">
                <Money value={t.taxable} decimals={0} className="tabular" />
              </td>
            </tr>
            <tr>
              <td className="py-1 pr-2 text-ink-3">Higher rate from / additional rate from</td>
              <td className="py-1 text-right text-ink-3">
                <Money value={t.higherFrom} decimals={0} className="tabular" /> / <Money value={t.additionalFrom} decimals={0} className="tabular" />
              </td>
            </tr>
          </tbody>
        </table>
      </details>
      <Notes notes={t.notes} />
    </div>
  );
}

function Allowances({ a }: { a: AllowancesResponse }) {
  const hide = usePrivateTitle();
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card title="ISA allowance" description="All ISAs together, including the LISA">
        <Meter label="Subscriptions" used={a.isa.used} limit={a.isa.allowance} atLeast={a.isa.incomplete !== null} />
        <Incomplete what="subscriptions" note={a.isa.incomplete} missing={a.isa.missing} />
        <ConfirmedNil what="subscriptions" list={a.isa.confirmedNil} />
        {a.isa.cashLimit < a.isa.allowance && (
          <div className="mt-4">
            <Meter label="Of which cash ISAs" used={a.isa.cashUsed} limit={a.isa.cashLimit} />
          </div>
        )}
        <Lines lines={a.isa.lines} />
        <Notes notes={a.isa.notes} />
      </Card>
      {a.lisa ? (
        <Card title="Lifetime ISA" description={
            <>
              Counts within the <PublicFigure>{money(a.isa.allowance, { decimals: 0 })}</PublicFigure> ISA allowance
            </>
          }>
          <Meter label="Contributions" used={a.lisa.contributed} limit={a.lisa.allowance} atLeast={a.lisa.incomplete !== null} />
          <Incomplete what="contributions" note={a.lisa.incomplete} missing={a.lisa.missing} />
          <ConfirmedNil what="contributions" list={a.lisa.confirmedNil} />
          <KeyValue
            className="mt-3"
            items={[
              ['Bonus earned on this year’s payments', <Money value={a.lisa.bonusEarned} />],
              ['Bonus received for them', <Money value={a.lisa.bonusReceived} />],
              ['Bonus still to come', <Money value={a.lisa.bonusStillDue} />],
            ]}
          />
          <Lines lines={a.lisa.lines} />
          <Notes notes={a.lisa.notes} />
        </Card>
      ) : (
        <Card title="Lifetime ISA">
          <p className="text-[13px] text-ink-3">No LISA recorded. If you have one, upload a screenshot and it will be picked up.</p>
        </Card>
      )}
      <Card title="Pension annual allowance" description="Your contributions (grossed up for tax relief) plus employer contributions">
        <Meter label="Contributions" used={a.pension.total} limit={a.pension.annualAllowance} atLeast={a.pension.incomplete !== null} />
        <Incomplete what="contributions" note={a.pension.incomplete} missing={a.pension.missing} />
        <ConfirmedNil what="contributions" list={a.pension.confirmedNil} />
        <KeyValue
          className="mt-3"
          items={[
            ['You paid', <Money value={a.pension.personal} />],
            ['With tax relief', <Money value={a.pension.personalGross} />],
            ['Employer', <Money value={a.pension.employer} />],
          ]}
        />
        {a.pension.carryForward.length > 0 && (
          <div className="mt-3 text-[13px]">
            <div className="mb-1 font-medium text-ink-2">Unused allowance you may be able to carry forward</div>
            <ul>
              {a.pension.carryForward.map((c) => (
                <li key={c.taxYear} className="flex justify-between text-ink-3">
                  <span>{c.taxYear}</span>
                  <span title={hide(namedYear(c.basis, [c.taxYear]))}>{c.unused === null ? 'not known' : <Money value={c.unused} decimals={0} />}</span>
                </li>
              ))}
            </ul>
            {carryNotes(a.pension.carryForward).map((b) => (
              <p key={b} className="mt-1 text-[12px] text-ink-3">
                <PrivateText rules>{b}</PrivateText>
              </p>
            ))}
          </div>
        )}
        <Lines lines={a.pension.lines} />
        <Notes notes={a.pension.notes} />
      </Card>
      <Card title="Savings interest" description={`Interest outside ISAs against what you can earn tax-free (${bandLabel(a.taxBand)})`}>
        <Meter label="Interest earned" used={a.savings.interest} limit={a.savings.allowance} atLeast={a.savings.incomplete !== null} overLabel="Taxable" />
        <Incomplete what="interest" note={a.savings.incomplete} missing={a.savings.missing} />
        <ConfirmedNil what="interest" list={a.savings.confirmedNil} />
        <Lines lines={a.savings.lines} />
        <Notes notes={a.savings.notes} />
        <div className="mt-4 border-t border-line pt-4">
          <Meter label="Dividends outside ISAs" used={a.dividends.amount} limit={a.dividends.allowance} overLabel="Taxable" />
          <Lines lines={a.dividends.lines} />
        </div>
        <TaxBandBreakdown t={a.taxBand} />
      </Card>
      {a.ruleNotes.length > 0 && (
        <Callout tone="neutral" title="Rule changes around this tax year" className="lg:col-span-2">
          <ul className="list-disc pl-4">
            {a.ruleNotes.map((n) => (
              <li key={n} data-public="true">
                {datedNote(n)}
              </li>
            ))}
          </ul>
        </Callout>
      )}
    </div>
  );
}

function statusBadge(item: SaItem) {
  switch (item.status) {
    case 'ready':
      return <StatusBadge status="good">Ready to check</StatusBadge>;
    case 'check':
      return <StatusBadge status="warn">Check carefully</StatusBadge>;
    case 'missing':
      return <StatusBadge status="bad">Missing</StatusBadge>;
    default:
      return <Badge tone="muted">Not applicable</Badge>;
  }
}

/** The year's return deadlines: the next one first in weight, those passed muted. */
function SaDeadlines({ sa }: { sa: SelfAssessmentResponse }) {
  const next = sa.deadlines.find((d) => !d.passed && !d.done);
  return (
    <Card title={`Deadlines for the ${sa.taxYear.label} return`} description="From GOV.UK’s Self Assessment deadlines. Registering late gives you a later filing date, but the tax is still due on 31 January.">
      <ul className="flex flex-col gap-1.5 text-[13px]">
        {sa.deadlines.map((d, i) => (
          <li key={i} className={cn('flex gap-3', d.passed || d.done ? 'text-ink-3' : d === next ? 'font-medium text-ink' : 'text-ink-2')}>
            <span className="w-28 shrink-0 tabular">{formatDate(d.date)}</span>
            <span>
              <PrivateText rules>{d.what}</PrivateText>
              {d.done ? ' (done, as you told the app)' : d.passed && ' (passed)'}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const SA_STATUS_LABELS: Record<SaStatus, string> = {
  'not-needed': 'Nothing to do for this year',
  'told-hmrc': 'HMRC told; the tax comes through my tax code',
  registered: 'Registered; the return is still to send',
  filed: 'Return sent; the tax is still to pay',
  paid: 'Return sent and settled (paid, nothing due, or through my tax code)',
};

/** Where this year's return stands, as you tell the app: it quiets the Overview's Self Assessment alerts. */
function SaStatusCard({ sa }: { sa: SelfAssessmentResponse }) {
  const toast = useToast();
  const owner = sa.ownerStatus;
  const [status, setStatus] = useState<SaStatus | ''>(owner.status ?? '');
  const [note, setNote] = useState(owner.note ?? '');
  const save = useApiMutation((v: { status?: SaStatus | null; note?: string; sendsReturns?: boolean }) => api('/self-assessment/status', { method: 'PUT', body: { taxYear: sa.taxYear.label, ...v } }), {
    onSuccess: () => toast({ tone: 'good', text: 'Saved' }),
  });
  // A note belongs to a status: with none, there is nothing to note.
  const changed = status !== (owner.status ?? '') || (status !== '' && note.trim() !== (owner.note ?? ''));
  return (
    <Card title={`Where your ${sa.taxYear.label} return stands`} description="What you tell the app here. The Overview reminds you of this year’s deadlines until they are done by it.">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <Select
            value={status}
            onChange={(e) => {
              const v = e.target.value as SaStatus | '';
              setStatus(v);
              if (!v) setNote('');
            }} aria-label={`Where your ${sa.taxYear.label} return stands`} className="w-80 max-w-full">
            <option value="">Not said</option>
            {(Object.keys(SA_STATUS_LABELS) as SaStatus[]).map((s) => (
              <option key={s} value={s}>
                {SA_STATUS_LABELS[s]}
              </option>
            ))}
          </Select>
          <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="A note, if you like" aria-label="Note" className="sensitive w-64 max-w-full" disabled={!status} />
          <Button size="sm" variant="primary" disabled={!changed} loading={save.isPending} onClick={() => save.mutate({ status: status || null, note })}>
            Save
          </Button>
        </div>
        <Checkbox checked={owner.sendsReturns} onChange={(v) => save.mutate({ sendsReturns: v })} label="I send a Self Assessment return every year" />
        {owner.updatedAt && <p className="text-[12px] text-ink-3">Last set {formatDate(owner.updatedAt.slice(0, 10))}.</p>}
        {save.error && <p role="alert" className="text-[12px] text-bad-ink">{save.error.message}</p>}
      </div>
    </Card>
  );
}

/** One SA102 page per job: what goes on each, from the source that counts. */
export function EmploymentPages({ sa }: { sa: SelfAssessmentResponse }) {
  if (!sa.employments.length) return null;
  return (
    <Card title="Employment pages (SA102): one per job" description="Each job’s page, as its figures stand. A P60 (or a P45 for a job you left) gives the figures to enter; check each against it." padded={false}>
      <ul className="divide-y divide-line border-t border-line">
        {sa.employments.map((e) => (
          <li key={e.key} className="px-5 py-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-medium text-ink">{e.employer}</div>
                <div className="text-xs text-ink-3">
                  <Dotted facts={[e.payeReference ? <PayeReference label="PAYE reference" value={e.payeReference} /> : 'PAYE reference not known', e.startedOn && `started ${formatDate(e.startedOn)}`, e.endedOn && `left ${formatDate(e.endedOn)}`]} />
                </div>
              </div>
              {e.final ? <StatusBadge status="good">The year’s figures</StatusBadge> : <StatusBadge status="warn">So far</StatusBadge>}
            </div>
            <KeyValue
              className="mt-2"
              items={[
                ['Pay', e.pay !== null ? <Money value={e.pay} /> : '—'],
                ['UK tax taken off', e.tax !== null ? <Money value={e.tax} /> : 'Not known'],
                ...(e.studentLoan !== null ? ([['Student loan deducted', <Money value={e.studentLoan} />]] as [string, React.ReactNode][]) : []),
                ...(e.postgraduateLoan !== undefined ? ([['Postgraduate loan deducted', <Money value={e.postgraduateLoan} />]] as [string, React.ReactNode][]) : []),
                ['From', e.basis],
              ]}
            />
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** HMRC's working out of the year, and the payments that settled it. */
function Settlement({ sa }: { sa: SelfAssessmentResponse }) {
  const s = sa.settlement;
  if (!s) return null;
  const paid = (l: { date: string; amount: number; accountId: string }) => (
    <Link to={`/transactions?accounts=${l.accountId}&period=custom&from=${l.date}&to=${l.date}`} className="text-accent hover:underline">
      paid in your bank on {formatDate(l.date)}
    </Link>
  );
  return (
    <Card title={`HMRC’s working out of ${sa.taxYear.label}`} description={`As HMRC’s page showed it on ${formatDate(s.asOf)}.`}>
      <div className="flex flex-col gap-1.5 text-[13px] text-ink-2">
        <div>
          {s.outcome === 'underpaid' ? 'You paid too little tax' : s.outcome === 'overpaid' ? 'You paid too much tax' : 'Nothing owed either way'}
          {s.amount !== undefined && (
            <>
              : <Money value={s.amount} />
            </>
          )}
          {s.calculatedOn && `, worked out on ${formatDate(s.calculatedOn)}`}.{' '}
          {s.outstanding > 0 ? (
            <span className="font-medium text-warn-ink">
              <Money value={s.outstanding} /> still to pay.
            </span>
          ) : s.outstanding < 0 ? (
            <span>
              <Money value={-s.outstanding} /> to be repaid to you.
            </span>
          ) : (
            <span>Nothing outstanding.</span>
          )}
        </div>
        {s.payments.map((p, i) => (
          <div key={i}>
            You paid <Money value={p.amount} /> by {p.how} on {formatDate(p.date)}
            {p.paidFrom ? <>, {paid(p.paidFrom)}</> : <span className="text-ink-3">; not found in your bank data</span>}.
          </div>
        ))}
        {s.refund && (
          <div>
            HMRC’s refund of <Money value={s.refund.amount} /> was {paid(s.refund)}.
          </div>
        )}
      </div>
    </Card>
  );
}

/** One section of the return: its items, each with where it goes, its basis, notes and sources. */
function SaSectionCard({ section, items, taxYear }: { section: SelfAssessmentResponse['sections'][number]; items: SaItem[]; taxYear: string }) {
  // A capital gains item says how many shares and when, which privacy mode hides with the amounts.
  const gains = (item: SaItem) => item.id === 'capital-gains';
  return (
    <Card title={section.title} description={section.description} padded={false}>
      <ul className="divide-y divide-line border-t border-line">
        {items.map((item) => (
          <li key={item.id} className="px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-ink">{item.label}</div>
                <div className="mt-0.5 text-xs text-ink-3">{item.where}</div>
              </div>
              <div className="flex items-center gap-3">
                {statusBadge(item)}
                <div className="text-right text-base font-semibold text-ink">{item.amount !== null ? <Money value={item.amount} /> : <span className="text-ink-3">—</span>}</div>
              </div>
            </div>
            <div className="mt-1 text-[13px] text-ink-2">
              Basis: <PrivateText rules>{item.basis}</PrivateText>
            </div>
            <Notes notes={item.notes} gains={gains(item)} />
            {gains(item) && (
              <Link to={`/tax/capital-gains?year=${encodeURIComponent(taxYear)}`} className="no-print mt-2 inline-block text-[13px] font-medium text-accent hover:underline">
                Each disposal’s working, and what settles the checks
              </Link>
            )}
            {item.sources.length > 0 && (
              <details className="mt-2 text-[13px]">
                <summary className="cursor-pointer text-ink-3 hover:text-ink">Sources ({item.sources.length})</summary>
                <ul className="mt-1 flex flex-col gap-0.5">
                  {item.sources.map((s) => (
                    <li key={s.type + s.id} className="flex justify-between gap-3 text-ink-2">
                      <span className="truncate">
                        {s.date && (gains(item) ? <Day date={s.date} /> : formatDate(s.date))}
                        {s.date && ' · '}
                        {s.type === 'account' ? (
                          <Link to={`/accounts/${s.id}`} className="hover:underline">
                            {s.label}
                          </Link>
                        ) : gains(item) ? (
                          <CgtText>{s.label}</CgtText>
                        ) : (
                          s.label
                        )}
                      </span>
                      {s.amount !== undefined && <Money value={s.amount} className="tabular" />}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** A hint that your gains or sales are over a limit: which is yours to know, so privacy mode hides all of it, as the Capital gains tab does. */
const isGainsHint = (reason: string) => /^(?:Capital gains|Disposal proceeds) over /.test(reason);

function SelfAssessment({ sa, taxYear }: { sa: SelfAssessmentResponse; taxYear: string }) {
  const publicDemo = usePublicDemo();
  const [showNA, setShowNA] = useState(false);
  return (
    <div className="flex flex-col gap-5">
      <CheckEverything text={sa.disclaimer} />
      <div className="no-print flex flex-wrap items-center justify-between gap-3">
        <div className="text-[13px] text-ink-2">
          Online filing and payment deadline for {sa.taxYear.label}: <span className="font-semibold text-ink">{formatDate(sa.taxYear.filingDeadline)}</span>
        </div>
        <div className="flex gap-2">
          <Button size="sm" icon={<Printer className="size-3.5" />} onClick={() => window.print()}>
            Print
          </Button>
          <ButtonLink href={`/api/self-assessment${qs({ taxYear, format: 'csv' })}`} size="sm" icon={<Download className="size-3.5" />}>
            Export CSV
          </ButtonLink>
        </div>
      </div>

      {/* By year: the same boxes are on every year's return, and one left open must not be saved to another's. */}
      {sa.taxReturn ? <TaxReturn key={`return ${sa.taxYear.label}`} r={sa.taxReturn} /> : <FigureOverlap warning={sa.overlapWarning} />}
      <SaStatusCard key={sa.taxYear.label} sa={sa} />
      <SaDeadlines sa={sa} />
      <Settlement sa={sa} />
      {sa.ni && (
        <Callout tone={sa.ni.status === 'not-full' ? 'warn' : 'neutral'} title={`National Insurance for ${sa.taxYear.label}`}>
          {sa.ni.status === 'full' ? 'A full year on your record.' : sa.ni.status === 'not-full' ? 'Not a full year on your record.' : sa.ni.status === 'not-available' ? 'Not on your record yet.' : (sa.ni.text ?? '')}{' '}
          {sa.ni.voluntaryCost !== undefined && (
            <>
              A voluntary contribution of <Money value={sa.ni.voluntaryCost} /> would fill it{sa.ni.payBy ? `, by ${formatDate(sa.ni.payBy)}` : ''}.{' '}
            </>
          )}
          <span className="text-ink-3">As HMRC’s page showed it on {formatDate(sa.ni.asOf)}.</span>{' '}
          <Link to="/investments" className="text-accent underline">
            Your whole record
          </Link>
        </Callout>
      )}

      {!sa.taxReturn && sa.mayNeedToFile.length > 0 && (
        <Card title="Why you might need to file" description="Hints only; check gov.uk/check-if-you-need-tax-return">
          <ul className="flex flex-col gap-2 text-[13px]">
            {sa.mayNeedToFile.map((m) => (
              <li key={m.reason} className="flex gap-2">
                <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn-ink" />
                <span className={isGainsHint(m.reason) ? 'sensitive' : undefined}>
                  <span className="font-medium text-ink">
                    <PrivateText rules>{m.reason}</PrivateText>.
                  </span>{' '}
                  <span className="text-ink-3">
                    <PrivateText rules>{m.detail}</PrivateText>
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {!sa.taxReturn && sa.sections.map((section) => {
        const items = section.items.filter((i) => showNA || i.status !== 'not-applicable');
        if (!items.length) return null;
        // Each job's own page follows the employment totals.
        if (section.id === 'employment')
          return (
            <Fragment key={section.id}>
              <SaSectionCard section={section} items={items} taxYear={taxYear} />
              <EmploymentPages sa={sa} />
            </Fragment>
          );
        return <SaSectionCard key={section.id} section={section} items={items} taxYear={taxYear} />;
      })}
      {!sa.taxReturn && <div className="no-print">
        <Button size="sm" variant="ghost" onClick={() => setShowNA((v) => !v)}>
          {showNA ? 'Hide' : 'Show'} items that don’t apply
        </Button>
      </div>}

      {!sa.taxReturn && <Card title="Before you file">
        <ul className="flex flex-col gap-2 text-[13px]">
          {sa.checklist.map((c) => (
            <li key={c.id} className="flex gap-2">
              {c.done ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" /> : <CircleDashed className="mt-0.5 size-4 shrink-0 text-ink-3" />}
              <span>
                <span className={cn('font-medium', c.done ? 'text-ink-2' : 'text-ink')}>{c.label}</span>
                {c.detail && !c.done && (
                  <span className="block text-ink-3">
                    <PrivateText rules>{c.detail}</PrivateText>
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs text-ink-3">
          Add figures by hand (for example from a P60 you have on paper) in Settings → Tax documents, or upload the document on the {publicDemo ? 'Import' : <Link to="/import" className="text-accent underline">Import</Link>} page.
        </p>
      </Card>}
    </div>
  );
}

/** The tax year an address asks for (?year=2024/25), or null when it is none there are rules for: a slip, or one not begun. */
export function askedYear(text: string | null, now = today()): string | null {
  const ty = parseTaxYear(text ?? '');
  return ty && ty.startYear >= TAX_YEAR_PARAMS[0]!.from && ty.startYear <= taxYearOf(now).startYear ? ty.label : null;
}

/**
 * Where a tab leads from another: the year you chose stays. Self Assessment opens on the last finished year, and
 * the others on this one, so from there the year shown goes too: its figures are to be held against that return.
 */
export function tabAddress(to: string, from: string, year: { chosen: string; shown: string }): string {
  return `${to === 'allowances' ? '/tax' : `/tax/${to}`}${qs({ year: year.chosen || (from === 'self-assessment' ? year.shown : '') })}`;
}

export default function TaxYear() {
  const { tab = 'allowances' } = useParams();
  const navigate = useNavigate();
  const years = useApi<string[]>(['tax-years'], '/tax-years');
  // The year is in the address (?year=2024/25), so an alert can open one, and each tab keeps the one you chose.
  const [search, setSearch] = useSearchParams();
  const asked = search.get('year');
  const year = askedYear(asked) ?? '';
  // Self Assessment is filed for a finished tax year, so default to the last completed one there.
  const defaultYear = tab === 'self-assessment' ? (years.data?.[1] ?? years.data?.[0]) : years.data?.[0];
  const ty = year || defaultYear || '';
  const allowances = useApi<AllowancesResponse>(['allowances', ty], ty ? `/allowances${qs({ taxYear: ty })}` : null);
  const sa = useApi<SelfAssessmentResponse>(['self-assessment', ty], ty && tab === 'self-assessment' ? `/self-assessment${qs({ taxYear: ty })}` : null);
  const payQ = useApi<PayResponse>(['pay', ty], ty && tab === 'pay' ? `/pay${qs({ taxYear: ty })}` : null);
  /** In place of figures not here yet: loading, or that they (or the years, which come first) could not be fetched. */
  const waiting = (what: string, figures?: { error: Error | null; refetch: () => Promise<unknown> }) => {
    const q = ty ? figures : years;
    if (!q?.error) return <Loading />;
    return (
      <Callout
        tone="bad"
        title={`Couldn’t load ${ty ? what : 'your tax years'}`}
        action={
          <Button size="sm" onClick={() => void q.refetch()}>
            Try again
          </Button>
        }
      >
        {q.error.message}
      </Callout>
    );
  };
  return (
    <div>
      <PageHeader
        title={`Tax year ${ty}`}
        subtitle={allowances.data ? `${formatDate(allowances.data.taxYear.start)} – ${formatDate(allowances.data.taxYear.end)}${allowances.data.taxYear.daysLeft !== null ? ` · ${allowances.data.taxYear.daysLeft} days left` : ''}` : <Holding>6 Apr 2026 – 5 Apr 2027 · 365 days left</Holding>}
        actions={
          <Select value={ty} onChange={(e) => setSearch({ year: e.target.value }, { replace: true })} className="w-36" aria-label="Tax year">
            {/* A year asked for from before your data starts is still the one shown. */}
            {[...(years.data ?? []), ...(year && years.data && !years.data.includes(year) ? [year] : [])].map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        }
      />
      <Tabs
        value={tab}
        onChange={(v) => navigate(tabAddress(v, tab, { chosen: year, shown: ty }))}
        tabs={[
          { value: 'allowances', label: 'Allowances' },
          { value: 'pay', label: 'Pay' },
          { value: 'capital-gains', label: 'Capital gains' },
          { value: 'self-assessment', label: 'Self Assessment prep' },
        ]}
      />
      {asked && !year && ty && (
        <Callout tone="neutral" className="mb-5">
          <span className="[overflow-wrap:anywhere]">“{asked.length > 40 ? `${asked.slice(0, 40)}…` : asked}” is not a tax year Counting House has figures for, so this is {ty}.</span>
        </Callout>
      )}
      <StaleNote query={[years, ...(tab === 'allowances' ? [allowances] : tab === 'pay' ? [payQ] : tab === 'self-assessment' ? [sa] : [])]} className="mt-3 mb-2" />
      {tab === 'allowances' && <InsightsPanel page="tax" title="Agent notes on your allowances" className="my-5" />}
      {tab === 'capital-gains' ? (
        ty ? (
          <Suspense fallback={<Loading />}>
            <CgtPanel taxYear={ty} />
          </Suspense>
        ) : (
          waiting('your capital gains')
        )
      ) : tab === 'pay' ? payQ.data ? <PayView pay={payQ.data} /> : waiting('your pay', payQ) : tab === 'self-assessment' ? sa.data ? <SelfAssessment sa={sa.data} taxYear={ty} /> : waiting('your Self Assessment prep', sa) : allowances.data ? <Allowances a={allowances.data} /> : waiting('your allowances', allowances)}
      {tab === 'allowances' && (
        <Link to={`/tax/self-assessment${qs({ year })}`} className="no-print mt-6 inline-flex items-center gap-1 text-[13px] font-medium text-accent hover:underline">
          Preparing a Self Assessment return? <ChevronRight className="size-4" />
        </Link>
      )}
    </div>
  );
}
