// One account of an import on its review page: where it goes, its balance and terms, what was checked,
// its rows (ReviewRows.tsx), payments found recorded twice, and its holdings.

import { CircleCheck, Info, ListChecks, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { ACCOUNT_TYPE_META, slugify } from '../../shared/accounts';
import type { OtherAccount } from '../../shared/api';
import { formatDate } from '../../shared/dates';
import { sectionChecks, type ReviewCheck } from '../../shared/review';
import type { DraftSection, DraftTransaction } from '../../shared/schema';
import { headlineApplies, RATE_NAMES } from '../../shared/terms';
import type { SourceHints } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, plural } from '../lib/format';
import { AccountTypeSelect } from './AccountForms';
import { PrivateText } from './Private';
import { ReviewRows, type Linking } from './ReviewRows';
import { limitName, RatesList } from './Terms';
import { Button, Callout, Card, Checkbox, Field, Input, Money, NumberInput, Select, tableClasses } from './ui';

const DATE_SOURCE_LABEL: Record<string, string> = {
  document: 'from the document',
  exif: 'from photo metadata',
  filename: 'from the file name',
  'file-modified': 'from the file’s date',
  upload: 'upload date: please check',
  manual: 'entered by you',
};

const CHECK_ICON = {
  ok: <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" role="img" aria-label="Passed" />,
  warn: <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn-ink" role="img" aria-label="Check this" />,
  info: <Info className="mt-0.5 size-4 shrink-0 text-ink-3" role="img" aria-label="For information" />,
};

/** What was checked on this account's rows, problems first. */
function ChecksPanel({ checks }: { checks: ReviewCheck[] }) {
  if (!checks.length) return null;
  const order = { warn: 0, info: 1, ok: 2 };
  const sorted = [...checks].sort((a, b) => order[a.status] - order[b.status]);
  const warnings = checks.filter((c) => c.status === 'warn').length;
  return (
    <div className="border-t border-line pt-4">
      <div className="mb-1.5 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <ListChecks className="size-4 shrink-0 text-ink-3" aria-hidden /> {warnings ? `${warnings} thing${warnings > 1 ? 's' : ''} to check against the original` : 'Checks passed'}
      </div>
      <ul className="flex flex-col gap-1.5">
        {sorted.map((c) => (
          <li key={c.id} className="flex items-start gap-2 text-[13px]">
            {CHECK_ICON[c.status]}
            <div className="min-w-0">
              <div className="text-ink">
                <PrivateText>{c.title}</PrivateText>
              </div>
              {c.detail && <div className="sensitive text-ink-3">{c.detail}</div>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The account a section goes into, and how checking it against that account is getting on. */
export interface Targeting {
  /** Choose another: its rows, its balance's sign and what it adds are worked out again for it. */
  onTarget: (target: DraftSection['target']) => void;
  checking: boolean;
  /** Why it could not be checked against the account chosen. */
  unchecked: string | undefined;
  /** Another account of yours it is shown to be of. */
  other: OtherAccount | undefined;
}

/** `onChange` is given the section as it is when the change is made: an answer still on its way undoes nothing. */
export function ReviewSection({ section, index, total, latest, periodFromRows, onChange, linking, targeting, onLook, focusFirst }: { focusFirst?: boolean; section: DraftSection; index: number; total: number; latest: string; periodFromRows: boolean; onChange: (change: (s: DraftSection) => DraftSection) => void; linking: Linking; targeting: Targeting; onLook: ((t: DraftTransaction & SourceHints) => void) | undefined }) {
  const { data, anyAccount, companyAccounts } = useAppData();
  const set = (patch: Partial<DraftSection>) => onChange((s) => ({ ...s, ...patch }));
  const target = section.target;
  const targetValue = target.mode === 'existing' ? target.accountId : target.mode === 'new' ? '__new' : '__skip';
  // The account chosen, yours or a company's (a company's own accounts are not among `data.accounts`).
  const chosen = target.mode === 'existing' ? anyAccount(target.accountId) : undefined;
  const type = target.mode === 'existing' ? chosen?.type : target.mode === 'new' ? target.account.type : undefined;
  const market = type ? ACCOUNT_TYPE_META[type].balanceMode === 'market' : false;
  const d = section.detected;
  // A document that does not print its period (an export, a screenshot of a list) covers its rows'
  // span; the range you chose can widen it (docs/FORMULAS.md §3).
  const rowDates = section.transactions.map((t) => t.date).sort();
  const [rowsFrom, rowsTo] = [rowDates[0] ?? '', rowDates.at(-1) ?? ''];
  // An investment account's list is offered only when the draft proposed its days: then they show, to change.
  // A page that lists no transactions (empty-list.ts) has only the days it covers.
  const emptyList = rowDates.length === 0 && section.coversWhy !== undefined;
  const coverable = emptyList || ((!market || section.coversFrom !== undefined || section.coversTo !== undefined) && !section.fromSchedule && rowDates.length > 0 && (periodFromRows || !section.periodStart));
  // Its rows' own days need no form: the two dates open on asking, or once either is given or proposed.
  const [days, setDays] = useState(false);
  const folded = !days && !emptyList && !section.coversWhy && section.coversFrom === undefined && section.coversTo === undefined;
  // Offered in one click: the one account it can be, or the one it is shown to be of.
  const offeredId = target.mode === 'skip' ? section.suggestedAccountId : targeting.other?.accountId;
  const offered = offeredId ? anyAccount(offeredId) : undefined;
  const into = target.mode === 'existing' ? chosen : target.mode === 'new' ? target.account : undefined;
  const chosenCompany = chosen?.companyId ? (companyAccounts?.find((g) => g.company.id === chosen.companyId)?.company.name ?? chosen.companyId) : undefined;
  const checks = target.mode === 'skip' ? [] : sectionChecks(section, { otherAccount: targeting.other, accountType: type, latest, periodFromRows, openedOn: into?.openedOn, closedOn: into?.closedOn });
  // Rows a check is about carry its title, so the problem is visible where it is.
  const flags = new Map<string, string[]>();
  for (const c of checks) if (c.status === 'warn') for (const k of c.rows ?? []) flags.set(k, [...(flags.get(k) ?? []), c.title]);
  // Copies recorded twice, as commit will see them: in the account chosen, and not where you ticked a
  // matching row in as a payment of its own.
  const counted = new Set(section.transactions.flatMap((t) => (t.include && t.duplicateOf ? [t.duplicateOf] : [])));
  const extraCopies = (section.extraCopies ?? []).filter((c) => target.mode === 'existing' && (!c.accountId || c.accountId === target.accountId) && !counted.has(c.keepId) && !counted.has(c.transactionId));

  return (
    <Card
      title={total > 1 ? `Account ${index + 1} of ${total}` : 'Account'}
      description={
        [d.institutionName, d.accountName, d.accountType ? ACCOUNT_TYPE_META[d.accountType].label : null, d.last4].some(Boolean) ? (
          <>
            {[d.institutionName, d.accountName, d.accountType ? ACCOUNT_TYPE_META[d.accountType].label : null].filter(Boolean).join(' · ')}
            {d.last4 && <span className="sensitive tabular-nums"> · ending {d.last4}</span>}
          </>
        ) : (
          'Details as read from the document'
        )
      }
    >
      <div className="flex flex-col gap-4">
        <div className={cn('grid gap-3', offered && 'sm:grid-cols-[1fr_auto] sm:items-end')}>
          <Field label="Import into" hint={section.matchReason}>
            <Select
              value={targetValue}
              onChange={(e) => {
                const v = e.target.value;
                if (v === '__skip') targeting.onTarget({ mode: 'skip' });
                else if (v === '__new')
                  targeting.onTarget({
                    mode: 'new',
                    account: target.mode === 'new' ? target.account : { id: slugify(`${d.institutionName ?? ''} ${d.accountName ?? 'account'}`, [...data.accounts, ...(companyAccounts ?? []).flatMap((g) => g.accounts)].map((a) => a.id)), name: d.accountName ?? 'New account', type: d.accountType ?? 'current', currency: section.currency, ...(d.last4 ? { last4: d.last4 } : {}), ...(d.institutionName ? { institutionName: d.institutionName } : {}) },
                  });
                else targeting.onTarget({ mode: 'existing', accountId: v });
              }}
            >
              <optgroup label="Your accounts">
                {data.accounts
                  // A director's loan takes no document: its movements are the payments you mark.
                  .filter((a) => a.status === 'open' && !ACCOUNT_TYPE_META[a.type].derived)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </optgroup>
              {data.accounts.some((a) => a.status === 'closed') && (
                <optgroup label="Closed accounts (for their old statements)">
                  {data.accounts
                    .filter((a) => a.status === 'closed' && !ACCOUNT_TYPE_META[a.type].derived)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                        {a.closedOn ? ` (closed ${formatDate(a.closedOn)})` : ''}
                      </option>
                    ))}
                </optgroup>
              )}
              {/* A company's own accounts, each under its company: its money, not yours. */}
              {(companyAccounts ?? []).map((g) => (
                <optgroup key={g.company.id} label={`${g.company.name}’s accounts (the company’s, not yours)`}>
                  {g.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                      {a.status === 'closed' ? ' (closed)' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
              {/* Never shown as another account: an account chosen that is in neither list says so. */}
              {target.mode === 'existing' && !chosen && <option value={target.accountId}>{companyAccounts === null ? `Loading… (${target.accountId})` : `Account not found: ${target.accountId}`}</option>}
              {/* An empty list covers only the account its page is of (ingest/draft.ts, emptyListProblem). */}
              {!emptyList && <option value="__new">+ Create a new account</option>}
              <option value="__skip">Don’t import this account</option>
            </Select>
            {chosenCompany && <div className="mt-1 text-[13px] text-ink-3">A company’s own account ({chosenCompany}): its rows get no category of yours and count in no figure of yours.</div>}
            {target.mode === 'existing' && !chosen && companyAccounts !== null && <div className="mt-1 text-[13px] text-bad-ink">This account is not in your data: choose where these rows go.</div>}
            {targeting.checking && <div className="mt-1 text-xs text-ink-3" role="status">Checking it against this account…</div>}
            {targeting.unchecked && (
              <div className="mt-1 text-xs text-bad-ink" role="alert">
                It could not be checked against this account, so it cannot be saved yet: {targeting.unchecked}{' '}
                <button type="button" className="text-accent hover:underline" onClick={() => targeting.onTarget(target)}>
                  Check it again
                </button>
              </div>
            )}
          </Field>
          {offered && (
            <Button size="sm" variant="primary" onClick={() => targeting.onTarget({ mode: 'existing', accountId: offered.id })}>
              Import into {offered.name}
            </Button>
          )}
        </div>
        {target.mode === 'new' && (
          <div className="grid gap-3 rounded-lg bg-panel-2 p-3 sm:grid-cols-2">
            <Field label="New account name">
              <Input value={target.account.name} onChange={(e) => set({ target: { ...target, account: { ...target.account, name: e.target.value } } })} />
            </Field>
            <Field label="Type">
              {/* Its kind says which way round its balance is, so it is checked again. */}
              <AccountTypeSelect value={target.account.type} onChange={(t) => targeting.onTarget({ ...target, account: { ...target.account, type: t } })} />
            </Field>
            <Field label="Provider">
              <Input value={target.account.institutionName ?? ''} onChange={(e) => set({ target: { ...target, account: { ...target.account, institutionName: e.target.value, institutionId: undefined } } })} />
            </Field>
            <Field label="Last 4 digits">
              <Input className="sensitive" value={target.account.last4 ?? ''} onChange={(e) => set({ target: { ...target, account: { ...target.account, last4: e.target.value.replace(/\D/g, '').slice(0, 6) || undefined } } })} />
            </Field>
            <Field label="Opened on (optional)">
              <Input type="date" value={target.account.openedOn ?? ''} onChange={(e) => set({ target: { ...target, account: { ...target.account, openedOn: e.target.value || undefined } } })} />
            </Field>
            <Field label="Closed on (if it has closed)" hint="Created as a closed account, worth nothing after this day">
              <Input type="date" value={target.account.closedOn ?? ''} onChange={(e) => set({ target: { ...target, account: { ...target.account, closedOn: e.target.value || undefined } } })} />
            </Field>
          </div>
        )}
        {section.fromSchedule && target.mode !== 'skip' && (
          <Callout tone="neutral">These rows are the payments its schedule says were made, not a statement of the account: they add to what you owe, and cover none of its days. Its balance comes from its own statements.</Callout>
        )}
        {target.mode !== 'skip' && (
          <>
            <div className={cn('border-t border-line pt-4', (section.fromSchedule || emptyList) && 'hidden')}>
              <Checkbox checked={section.recordBalance} onChange={(v) => set({ recordBalance: v })} label={<span className="font-medium text-ink">Record the {market ? 'value' : 'balance'}</span>} />
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <Field label={market ? 'Value' : 'Balance'} hint={type && ACCOUNT_TYPE_META[type].liability ? 'Money owed is negative' : undefined}>
                  <NumberInput signed value={section.balance} onValue={(v) => onChange((s) => (v === s.balance ? s : { ...s, balance: v, balanceSetBy: 'user', inCredit: undefined }))} placeholder={section.transactions.length ? 'Balance shown in your app' : ''} />
                </Field>
                <Field label="On" hint={section.balanceDateSource ? DATE_SOURCE_LABEL[section.balanceDateSource] : undefined} error={section.balanceDateSource === 'upload' ? 'The date could not be read; set the date the screenshot was taken' : undefined}>
                  <Input type="date" value={section.balanceDate ?? ''} onChange={(e) => set({ balanceDate: e.target.value, balanceDateSource: 'manual' })} />
                </Field>
                {(['contributions', 'gain', 'bonusToDate', 'taxYearContributions', 'taxYearInterest', 'cash', 'availableBalance', 'annualIncome'] as const)
                  .filter((k) => section[k] !== undefined)
                  .map((k) => (
                    <Field key={k} label={{ contributions: 'Total paid in', gain: 'Growth (as shown)', bonusToDate: 'LISA bonus received', taxYearContributions: 'Paid in this tax year', taxYearInterest: 'Interest added this tax year', cash: 'Uninvested cash', availableBalance: 'Available', annualIncome: 'Income per year' }[k]}>
                      <NumberInput signed={k === 'gain' || k === 'availableBalance'} value={section[k]} onValue={(v) => set({ [k]: v })} />
                    </Field>
                  ))}
              </div>
              {type && ACCOUNT_TYPE_META[type].liability && section.recordBalance && section.balance !== undefined && section.balance > 0 && (
                <Checkbox className="mt-3" checked={section.inCredit ?? false} onChange={(v) => set({ inCredit: v || undefined })} label="It really is in credit: the lender owes you this" />
              )}
              {section.transactions.length > 0 && section.balance === undefined && !market && (
                <p className="mt-2 text-[13px] text-ink-3">This export has no balance. Add the one your app shows, and its date, so this account’s history can be rebuilt accurately.</p>
              )}
            </div>
            {(section.creditLimit !== undefined || section.interestRate !== undefined || section.terms) && (
              <div className="border-t border-line pt-4">
                <div className="text-[13px] font-medium text-ink">Its terms</div>
                <div className="text-[13px] text-ink-3">Kept as the account’s terms{section.balanceDate ?? section.periodEnd ? ` on ${formatDate((section.balanceDate ?? section.periodEnd)!)}` : ''}, whether or not the {market ? 'value' : 'balance'} is recorded.</div>
                {(section.creditLimit !== undefined || section.interestRate !== undefined) && (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    {section.creditLimit !== undefined && (
                      <Field label={limitName(type)}>
                        <NumberInput value={section.creditLimit} onValue={(v) => set({ creditLimit: v })} />
                      </Field>
                    )}
                    {section.interestRate !== undefined && (
                      <Field label={`${RATE_NAMES[headlineApplies(type ?? 'current')]} (% a year)`}>
                        <NumberInput value={section.interestRate} onValue={(v) => set({ interestRate: v })} />
                      </Field>
                    )}
                  </div>
                )}
                {section.terms && (section.terms.rates.length > 0 || section.terms.minimumPayment !== undefined) && (
                  <div className="mt-2">
                    <RatesList terms={section.terms} type={type} now={section.balanceDate ?? section.periodEnd} />
                  </div>
                )}
              </div>
            )}
            <ChecksPanel checks={checks} />
            {coverable && section.coversWhy && <div className="text-[13px] text-ink-3">Proposed: {section.coversWhy} Change the dates below if that is wrong.</div>}
            {coverable &&
              (folded ? (
                <div className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-ink-3">
                  <span>
                    It doesn’t print its period, so it covers its rows: <span className="tabular-nums">{formatDate(rowsFrom)}</span> to <span className="tabular-nums">{formatDate(rowsTo)}</span>.
                  </span>
                  <button type="button" className="text-accent hover:underline" onClick={() => setDays(true)}>
                    It covers more days
                  </button>
                </div>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field
                    label={emptyList ? 'No transactions from' : 'It covers from (optional)'}
                    hint={emptyList ? 'You can narrow the dates, not widen them. With either empty, no days are recorded.' : `It doesn’t print its period, so it counts from its first row, ${formatDate(rowsFrom)}. Give the first day of the range you exported, if earlier.`}
                    error={emptyList ? (section.coversFrom && section.coversTo && section.coversFrom > section.coversTo ? 'That’s after the last day' : undefined) : section.coversFrom && section.coversFrom > rowsFrom ? `It has rows from ${formatDate(rowsFrom)}` : undefined}
                  >
                    <Input type="date" max={emptyList ? section.coversTo : rowsFrom} value={section.coversFrom ?? ''} onChange={(e) => set({ coversFrom: e.target.value || undefined })} />
                  </Field>
                  <Field
                    label={emptyList ? 'To' : 'To (optional)'}
                    hint={emptyList ? 'The last whole day it lists nothing for.' : `Its last row is ${formatDate(rowsTo)}. Give the last day of the range, if later.`}
                    error={!emptyList && section.coversTo && section.coversTo < rowsTo ? `It has rows up to ${formatDate(rowsTo)}` : section.coversTo && section.coversTo > latest ? 'That’s after it was uploaded' : undefined}
                  >
                    <Input type="date" min={emptyList ? section.coversFrom : rowsTo} max={latest} value={section.coversTo ?? ''} onChange={(e) => set({ coversTo: e.target.value || undefined })} />
                  </Field>
                </div>
              ))}
            {section.transactions.length > 0 && <ReviewRows section={section} flags={flags} categorised={!chosenCompany} linking={linking} onChange={onChange} onLook={onLook} {...(focusFirst ? { focusFirst } : {})} />}
            {extraCopies.length > 0 && (
              <Callout tone="warn" title={`${plural(extraCopies.length, 'payment')} recorded twice`}>
                <p className="mb-2">This account has {extraCopies.length === 1 ? 'it' : 'them'} twice, and this document shows {extraCopies.length === 1 ? 'it' : 'each'} once. A ticked copy is taken away when you commit; the other stays.</p>
                <ul className="flex flex-col gap-2">
                  {extraCopies.map((c) => (
                    <li key={c.transactionId}>
                      <Checkbox
                        checked={c.remove}
                        onChange={(v) => onChange((s) => ({ ...s, extraCopies: s.extraCopies?.map((x) => (x.transactionId === c.transactionId ? { ...x, remove: v } : x)) }))}
                        label={
                          <span>
                            Take away the copy “{c.description}”, {formatDate(c.date)}, <Money value={c.amount} currency={section.currency} />
                            {c.fromFile ? ` (from ${c.fromFile})` : ''}
                          </span>
                        }
                      />
                      <div className="ml-6 text-xs text-ink-3">{c.sameBalance
                          ? 'Both copies show the same balance after them: the same payment.'
                          : c.nearby
                            ? 'Recorded again a few days away, under the same name. This statement lists every payment of its period, adds up, and shows it once: the same payment.'
                            : 'It is recorded more times than this document shows it: check it is not a second payment before taking it away.'}</div>
                    </li>
                  ))}
                </ul>
              </Callout>
            )}
            {section.holdings.length > 0 && (
              <div>
                <Checkbox checked={section.recordHoldings} onChange={(v) => set({ recordHoldings: v })} label={<span className="font-medium text-ink">Record {plural(section.holdings.length, 'holding')}</span>} />
                <table className={cn(tableClasses.table, 'mt-2')}>
                  <thead>
                    <tr>
                      <th className={tableClasses.th}>Holding</th>
                      <th className={cn(tableClasses.th, 'text-right')}>Units</th>
                      <th className={cn(tableClasses.th, 'text-right')}>Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {section.holdings.map((h, i) => (
                      <tr key={i}>
                        <td className={tableClasses.td}>
                          {h.name}
                          <div className="text-xs text-ink-3">{[h.isin, h.sedol, h.ticker, h.assetClass].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td className={cn(tableClasses.td, tableClasses.num)}><span className="sensitive">{h.units ?? '—'}</span></td>
                        <td className={cn(tableClasses.td, tableClasses.num)}>
                          <Money value={h.value} currency={h.currency} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

