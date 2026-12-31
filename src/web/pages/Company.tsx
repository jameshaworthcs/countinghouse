// A company you keep the books of (companies.json, `books`): its deadlines, its cash and your
// director's loan with it, and its records. All of it from the company's own routes
// (routes/company-books.ts), never a personal one; nothing here counts in a figure of yours.
//
// The Overview opens with the page. Every other tab is a file of its own, fetched when it is opened.

import { ArrowRight, Building2 } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { CompanyAccountsGroup, CompanyBooksListItem, CompanyBooksResponse } from '../../shared/api';
import type { CompanyDeadline } from '../../shared/company-books';
import { formatDate, today } from '../../shared/dates';
import { DEADLINE_WARN_DAYS } from '../../shared/deadlines';
import { toMinor, fromMinor } from '../../shared/money';
import { Badge, Button, Callout, Card, EmptyState, failedToLoad, Loading, LoadState, Money, PageHeader, Select, StaleNote, StatusBadge, tableClasses, TableScroll, Tabs, useToast } from '../components/ui';
import { api, useApi, useApiMutation } from '../lib/api';
import { usePublicDemo } from '../lib/data';
import { KeepBooks } from '../components/KeepBooks';
import { cn } from '../lib/format';
import { inPublicDemo } from '../lib/nav';

const BooksTab = lazy(() => import('../components/CompanyLedger').then((m) => ({ default: m.BooksTab })));
const AccountsTab = lazy(() => import('../components/CompanyAccounts').then((m) => ({ default: m.AccountsTab })));
const FilingTab = lazy(() => import('../components/CompanyFiling').then((m) => ({ default: m.FilingTab })));
const VatTab = lazy(() => import('../components/CompanyVat').then((m) => ({ default: m.VatTab })));
const CorporationTaxTab = lazy(() => import('../components/CompanyTax').then((m) => ({ default: m.CorporationTaxTab })));
const DividendsTab = lazy(() => import('../components/CompanyDividends').then((m) => ({ default: m.DividendsTab })));
const CompanyAskTab = lazy(() => import('../components/CompanyAskTab').then((m) => ({ default: m.CompanyAskTab })));
const SettingsTab = lazy(() => import('../components/CompanySettings').then((m) => ({ default: m.SettingsTab })));
const FilingDialog = lazy(() => import('../components/CompanyFilings').then((m) => ({ default: m.FilingDialog })));

const TABS = [
  { value: 'overview', label: 'Overview' },
  { value: 'books', label: 'Books' },
  { value: 'accounts', label: 'Accounts' },
  { value: 'filing', label: 'Filing' },
  { value: 'vat', label: 'VAT' },
  { value: 'corporation-tax', label: 'Corporation Tax' },
  { value: 'dividends', label: 'Dividends' },
  { value: 'ask', label: 'Ask' },
  { value: 'settings', label: 'Settings' },
] as const;
type Tab = (typeof TABS)[number]['value'];

/** A deadline's state, as a badge: done (filed late marked), overdue, due within 14 days, due soon, later. */
function DeadlineBadge({ d }: { d: CompanyDeadline }) {
  if (d.status === 'done')
    return (
      <span className="flex flex-wrap gap-1">
        <StatusBadge status="good">{d.nothingToPay ? 'Nothing to pay' : 'Done'}</StatusBadge>
        {d.filedLate && <Badge tone="warn">Filed late</Badge>}
      </span>
    );
  if (d.status === 'overdue') return <StatusBadge status="bad">Overdue</StatusBadge>;
  if (d.status === 'due-soon') return <StatusBadge status={d.days <= DEADLINE_WARN_DAYS ? 'warn' : 'info'}>{d.days === 0 ? 'Due today' : `Due in ${d.days} day${d.days === 1 ? '' : 's'}`}</StatusBadge>;
  return <span className="text-xs text-ink-3">In {d.days} days</span>;
}

/** Its period has ended, so a filing for it can be recorded. */
const recordable = (d: CompanyDeadline) => d.status !== 'done' && d.period.end < today();

/**
 * What can be done about a deadline whose period has ended: record its filing, and for Corporation Tax,
 * say in one click there is nothing to pay (a £0 payment: done, never late).
 */
function RecordButtons({ d, companyId, onRecord }: { d: CompanyDeadline; companyId: string; onRecord: (d: CompanyDeadline) => void }) {
  const toast = useToast();
  const nothing = useApiMutation(() => api(`/companies/${companyId}/filings`, { method: 'POST', body: { kind: 'ct-payment', ...(d.period.start ? { periodStart: d.period.start } : {}), periodEnd: d.period.end, filedOn: today(), figures: { amount: 0 } } }), {
    onSuccess: () => toast({ tone: 'good', text: 'Recorded: no tax to pay' }),
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  if (!recordable(d)) return null;
  return (
    <span className="inline-flex flex-wrap justify-end gap-1.5">
      {d.kind === 'ct-payment' && (
        <Button size="sm" variant="ghost" loading={nothing.isPending} onClick={() => nothing.mutate(undefined)}>
          Nothing to pay
        </Button>
      )}
      <Button size="sm" onClick={() => onRecord(d)}>
        Record it
      </Button>
    </span>
  );
}

function DeadlineRows({ list, companyId, onRecord }: { list: CompanyDeadline[]; companyId: string; onRecord?: (d: CompanyDeadline) => void }) {
  return (
    <>
      {list.map((d) => (
        <tr key={d.id}>
          <td className={cn(tableClasses.td, 'align-top whitespace-nowrap tabular sm:align-middle')}>{formatDate(d.due)}</td>
          <td className={tableClasses.td}>
            <div className={d.status === 'done' ? 'text-ink-2' : 'font-medium text-ink'}>{d.title}</div>
            <div className="text-[12px] text-ink-3">
              {d.to} · {d.rule}
              {d.filing && ` · filed ${formatDate(d.filing.filedOn)}${d.filing.reference ? `, ${d.filing.reference}` : ''}`}
            </div>
            {/* On a phone its state and button sit under it. */}
            <div className="mt-1.5 flex flex-wrap items-center gap-2 sm:hidden">
              <DeadlineBadge d={d} />
              {onRecord && <RecordButtons d={d} companyId={companyId} onRecord={onRecord} />}
            </div>
          </td>
          <td className={cn(tableClasses.td, 'hidden sm:table-cell')}>
            <DeadlineBadge d={d} />
          </td>
          <td className={cn(tableClasses.td, 'hidden text-right sm:table-cell')}>
            {onRecord && <RecordButtons d={d} companyId={companyId} onRecord={onRecord} />}
          </td>
        </tr>
      ))}
    </>
  );
}

/** Done deadlines shown before you ask for all of them. */
const DONE_SHOWN = 8;

/** Its deadlines: those still to do first, by due day; then those done, newest first. */
function DeadlinesCard({ view, onRecord }: { view: CompanyBooksResponse; onRecord: (d: CompanyDeadline) => void }) {
  const open = view.deadlines.filter((d) => d.status !== 'done');
  const done = view.deadlines.filter((d) => d.status === 'done').reverse();
  // The latest done ones; the rest on asking.
  const [allDone, setAllDone] = useState(false);
  const shownDone = allDone ? done : done.slice(0, DONE_SHOWN);
  return (
    <Card
      title="Deadlines"
      description="Worked out from its dates and the rules in force (each one’s rule is given). Not worked out: Corporation Tax instalments (large companies), a later date HMRC’s notice gives, a period shortened by notice (3 months from it), extensions, and PAYE."
      padded={false}
    >
      {view.deadlines.length === 0 ? (
        <div className="p-5">
          <EmptyState title="No deadlines">Its periods begin after today.</EmptyState>
        </div>
      ) : (
        <TableScroll label="Deadlines">
          <table className={tableClasses.table}>
            <thead>
              <tr>
                <th className={tableClasses.th}>Due</th>
                <th className={tableClasses.th}>What</th>
                <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>State</th>
                <th className={cn(tableClasses.th, 'hidden sm:table-cell')}>
                  <span className="sr-only">Record</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <DeadlineRows list={open} companyId={view.company.id} onRecord={onRecord} />
              {done.length > 0 && (
                <tr>
                  <td colSpan={4} className="bg-panel-2 px-3 py-1.5 text-[12px] font-medium text-ink-3">
                    Done
                  </td>
                </tr>
              )}
              <DeadlineRows list={shownDone} companyId={view.company.id} />
            </tbody>
          </table>
          {done.length > DONE_SHOWN && (
            <div className="px-3 py-2">
              <Button size="sm" variant="ghost" onClick={() => setAllDone((v) => !v)}>
                {allDone ? 'Show the latest only' : `Show all ${done.length} done`}
              </Button>
            </div>
          )}
        </TableScroll>
      )}
    </Card>
  );
}

/** What needs doing: overdue first, then due within 60 days. */
function TodoCard({ view, onRecord }: { view: CompanyBooksResponse; onRecord: (d: CompanyDeadline) => void }) {
  const todo = view.deadlines.filter((d) => d.status === 'overdue' || d.status === 'due-soon');
  return (
    <Card title="What needs doing" description="Overdue, or due within 60 days. Check each date with Companies House or HMRC.">
      {todo.length === 0 ? (
        <p className="text-[13px] text-ink-3">Nothing is due in the next 60 days.</p>
      ) : (
        <ul className="flex flex-col gap-2 text-[13px]">
          {todo.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2">
              <DeadlineBadge d={d} />
              <span className="min-w-0 flex-1 text-ink">
                {d.title}, by {formatDate(d.due)}
              </span>
              <RecordButtons d={d} companyId={view.company.id} onRecord={onRecord} />
            </li>
          ))}
        </ul>
      )}
      {view.withinCharge?.assumed && (
        <p className="mt-3 text-[13px] text-ink-3">
          <Badge tone="muted">Assumed</Badge> Its Corporation Tax periods start at incorporation: the records do not say when it came within the charge (began business, or had income such as interest). Set it in Settings.
        </p>
      )}
      {view.withinCharge && view.withinCharge.from === null && (
        <p className="mt-3 text-[13px] text-ink-3">Dormant for Corporation Tax: no CT600 or payment is listed. If HMRC sends a notice to deliver a Company Tax Return, one is due all the same.</p>
      )}
      {view.problems.length > 0 && (
        <Callout tone="warn" className="mt-3" title="Its records need a look">
          <ul className="list-disc pl-4">
            {view.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      )}
    </Card>
  );
}

/** The company's own accounts (never yours), and your director's loan with it. */
function MoneyCard({ view }: { view: CompanyBooksResponse }) {
  const groups = useApi<CompanyAccountsGroup[]>(['company-accounts'], '/company-accounts');
  const group = groups.data?.find((g) => g.company.id === view.company.id);
  const total = group ? fromMinor(group.accounts.reduce((n, a) => n + toMinor(a.balanceGBP ?? 0), 0)) : null;
  const loan = view.directorLoan;
  return (
    <Card title="Its cash" description="Its own accounts, at their latest balances: the company’s money, in none of your figures.">
      <StaleNote query={groups} className="mb-2" />
      {!groups.data ? (
        <LoadState query={groups} what="its accounts" />
      ) : !group?.accounts.length ? (
        <p className="text-[13px] text-ink-3">
          None of its accounts is kept here. Add one on the{' '}
          <Link to="/accounts" className="text-accent underline underline-offset-2">
            Accounts page
          </Link>
          , saying it is the company’s.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-[13px]">
          {group.accounts.map((a) => (
            <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3">
              <Link to={`/accounts/${a.id}`} className="text-ink hover:underline">
                {a.name}
                {a.asOf && <span className="text-ink-3"> · {formatDate(a.asOf)}</span>}
              </Link>
              <Money value={a.balanceGBP} className="tabular" />
            </li>
          ))}
          {group.accounts.length > 1 && (
            <li className="flex justify-between border-t border-line pt-1.5 font-medium">
              <span>Together</span>
              <Money value={total} className="tabular" />
            </li>
          )}
        </ul>
      )}
      <div className="mt-4 border-t border-line pt-3 text-[13px]">
        {loan ? (
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <Link to={`/accounts/${loan.accountId}`} className="inline-flex items-center gap-1 text-accent hover:underline">
              Your director’s loan <ArrowRight className="size-3.5" />
            </Link>
            <span className="text-ink-2">
              {loan.balance === null ? 'no balance yet' : <Money value={loan.balance} className="tabular" />}
              <span className="text-ink-3"> {loan.balance !== null && loan.balance < 0 ? '(you owe it)' : '(it owes you)'}</span>
            </span>
          </div>
        ) : (
          <span className="text-ink-3">No director’s loan account is linked: add one from the company’s card on its shares account.</span>
        )}
      </div>
    </Card>
  );
}

/** One tab's content, by its name. Keyed by the company: switching company starts each afresh. */
function TabBody({ tab, view, onRecord }: { tab: Tab; view: CompanyBooksResponse; onRecord: (d?: CompanyDeadline) => void }): ReactNode {
  const companyId = view.company.id;
  const books = view.books!;
  switch (tab) {
    case 'books':
      return <BooksTab key={companyId} companyId={companyId} periods={view.periods.accounts} />;
    case 'accounts':
      return <AccountsTab key={companyId} companyId={companyId} />;
    case 'filing':
      return <FilingTab key={companyId} companyId={companyId} />;
    case 'vat':
      return <VatTab key={companyId} companyId={companyId} filings={books.filings} booksUpdatedAt={books.updatedAt} />;
    case 'corporation-tax':
      return <CorporationTaxTab key={companyId} companyId={companyId} />;
    case 'dividends':
      return <DividendsTab key={companyId} companyId={companyId} />;
    case 'ask':
      return <CompanyAskTab key={companyId} companyId={companyId} companyName={view.company.name} />;
    case 'settings':
      return <SettingsTab view={view} onRecord={() => onRecord()} />;
    default:
      return (
        <>
          <section className="grid gap-5 lg:grid-cols-2">
            <TodoCard view={view} onRecord={onRecord} />
            <MoneyCard view={view} />
          </section>
          <DeadlinesCard view={view} onRecord={onRecord} />
        </>
      );
  }
}

export default function Company() {
  const { id = '', tab: tabParam } = useParams();
  const tab: Tab = TABS.find((t) => t.value === tabParam)?.value ?? 'overview';
  const navigate = useNavigate();
  const publicDemo = usePublicDemo();
  const q = useApi<CompanyBooksResponse>(['company-books', id], `/companies/${id}/books`);
  const list = useApi<CompanyBooksListItem[]>(['company-books'], '/company-books');
  /** Recording a filing: for a deadline, or any (`{}`). */
  const [recording, setRecording] = useState<{ deadline?: CompanyDeadline | undefined } | null>(null);
  const view = q.data;
  // The previous company's data shows while another loads: wait for this one's.
  if (failedToLoad(q) || !view || view.company.id !== id) return <LoadState query={q} what="this company" page="Company" />;
  const others = (list.data ?? []).filter((c) => c.id !== id);
  return (
    <div>
      <PageHeader
        title={view.company.name}
        subtitle={[view.company.number ? `Company ${view.company.number}` : '', view.books ? `incorporated ${formatDate(view.books.incorporatedOn)}` : '', 'its own records, apart from yours'].filter(Boolean).join(' · ')}
        actions={
          others.length > 0 ? (
            <Select value={id} onChange={(e) => void navigate(`/company/${e.target.value}${tab === 'overview' ? '' : `/${tab}`}`)} aria-label="Company" className="w-56">
              {[{ id, name: view.company.name }, ...others].map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          ) : undefined
        }
      />
      <StaleNote query={q} className="mb-3" />
      {!view.books ? (
        <Card title="Its books are not kept here yet" description="Keep them here to see its deadlines: accounts and confirmation statements at Companies House, Corporation Tax and VAT at HMRC.">
          <KeepBooks companyId={view.company.id} companyName={view.company.name} />
        </Card>
      ) : (
        <>
          <Tabs value={tab} onChange={(v) => void navigate(v === 'overview' ? `/company/${id}` : `/company/${id}/${v}`)} tabs={TABS.filter((t) => !publicDemo || inPublicDemo(`/company/${id}/${t.value}`))} />
          <div className="mt-5 flex flex-col gap-5">
            {/* Keyed by the tab, so opening one shows it is on its way instead of leaving the last one up. */}
            <Suspense key={tab} fallback={<Loading label={`Opening ${TABS.find((t) => t.value === tab)!.label}…`} />}>
              <TabBody tab={tab} view={view} onRecord={(deadline) => setRecording({ deadline })} />
            </Suspense>
          </div>
        </>
      )}
      {recording && (
        <Suspense fallback={null}>
          <FilingDialog companyId={view.company.id} deadline={recording.deadline} onClose={() => setRecording(null)} />
        </Suspense>
      )}
      <p className="mt-6 flex items-start gap-1.5 text-xs text-ink-3">
        <Building2 className="mt-0.5 size-3.5 shrink-0" aria-hidden /> Deadlines are worked out from the dates here and the rules in force; check each with Companies House or HMRC. They are the company’s, and count in none of your figures.
      </p>
    </div>
  );
}
