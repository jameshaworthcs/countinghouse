import { RefreshCw } from 'lucide-react';
import { Fragment } from 'react';
import { Link } from 'react-router';
import type { DataHealthResponse, Handover } from '../../../shared/api';
import { type MissingRate, type WithMissingRates } from '../../../shared/not-counted';
import { formatDate } from '../../../shared/dates';
import { CoverageGaps, CoverageGrid } from '../../components/Coverage';
import { HandoverText } from '../../components/Handover';
import { Button, Callout, Card, LoadState, Money, StaleNote, StatusBadge, tableClasses } from '../../components/ui';
import { useApi } from '../../lib/api';
import { cn, money } from '../../lib/format';
import { PrivateText, PublicFigure } from '../../components/Private';

/** Each link between two of your accounts, with whether the money carried over adds up (docs/FORMULAS.md §9). */
function Handovers({ list }: { list: Handover[] }) {
  return (
    <Card title="Accounts that carry on from another" description="For accounts that share a number, the closing and opening balances should match. A gap can mean a missing statement or payment.">
      <ul className="flex flex-col divide-y divide-line text-[13px]">
        {list.map((x) => (
          <li key={x.newer.accountId} className="py-2">
            <div>
              <Link to={`/accounts/${x.newer.accountId}`} className="font-medium text-accent hover:underline">
                {x.newer.name}
              </Link>{' '}
              <span className="text-ink-2">carries on from</span>{' '}
              <Link to={`/accounts/${x.older.accountId}`} className="font-medium text-accent hover:underline">
                {x.older.name}
              </Link>{' '}
              <span className="text-ink-2">from {formatDate(x.from)}</span>
            </div>
            <div className="text-ink-3">
              <HandoverText h={x} />
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Each currency something of yours is in that has no exchange rate, so no total in pounds has it (docs/FORMULAS.md §2). */
function MissingRates({ list }: { list: MissingRate[] }) {
  const links = (accounts: MissingRate['accounts']) =>
    accounts.map((a, i) => (
      <Fragment key={a.id}>
        {i > 0 && ', '}
        <Link to={`/accounts/${a.id}`} className="text-accent hover:underline">
          <PrivateText>{a.name}</PrivateText>
        </Link>
      </Fragment>
    ));
  return (
    <Callout tone="warn" title={`No exchange rate for ${list.map((r) => r.currency).join(', ')}`}>
      <ul className="flex flex-col gap-1">
        {list.map((r) => (
          <li key={r.currency}>
            {r.currency}:{' '}
            {links(r.accounts)}
            {r.taxTakenOff && (
              <>
                {r.accounts.length > 0 && '; '}tax taken off dividends on {links(r.taxTakenOff)}
              </>
            )}
            {r.documents.length > 0 && <PrivateText>{`${r.accounts.length || r.taxTakenOff ? '; ' : ''}tax documents from ${r.documents.join(', ')}`}</PrivateText>}
          </li>
        ))}
      </ul>
      <div className="mt-1">
        Totals in pounds leave these out until there is one.{' '}
        <Link to="/settings#extraction" className="text-accent hover:underline">
          Add a rate in Settings
        </Link>
        .
      </div>
    </Callout>
  );
}

export function Health() {
  const q = useApi<DataHealthResponse & WithMissingRates>(['data-health'], '/data-health');
  const h = q.data;
  if (!h) return <LoadState query={q} what="your data’s health" />;
  const clean =
    !h.remotes && !h.missingRates?.length &&
    !h.issues.length && !h.gaps.length && !h.noBalance.length && !h.stale.length && !h.coverageGaps?.some((g) => g.evidence.status === 'unexplained') && !h.handovers?.some((x) => x.status === 'unexplained') && !h.closedHolding?.length && !h.directorLoans?.length && !h.marksThatDoNotCount?.length;
  const cov = h.coverage;
  return (
    <div className="flex flex-col gap-5">
      <StaleNote query={q} />
      {clean && <Callout tone="good" title="All good">No problems found in your data.</Callout>}
      {h.remotes && (
        <Callout tone={h.remotes.public ? 'bad' : 'warn'} title="Your data repository has a remote">
          {h.remotes.warning}
        </Callout>
      )}
      {(h.missingRates?.length ?? 0) > 0 && <MissingRates list={h.missingRates!} />}
      {cov && cov.accounts.length > 0 && (
        <Card
          title="Coverage"
          description="A ✓ marks a complete month across all accounts. Averages, projections and signals use only days covered by every account."
          padded={false}
        >
          <div className="px-5 py-3">
            <CoverageGrid cov={cov} />
          </div>
        </Card>
      )}
      <CoverageGaps gaps={h.coverageGaps ?? []} confirmations={h.confirmations ?? []} gridFrom={cov?.months[0] ? `${cov.months[0]}-01` : undefined} openTaxYear={h.openTaxYear} />
      {h.issues.length > 0 && (
        <Card title="Problems in the data files" description="Records that don’t match the format are kept untouched and ignored until fixed.">
          <ul className="flex flex-col gap-1.5 text-[13px]">
            {h.issues.map((i, n) => (
              <li key={n} className="flex gap-2">
                <StatusBadge status={i.severity === 'error' ? 'bad' : 'warn'}>{i.severity}</StatusBadge>
                <code className="text-ink-2">{i.file}</code>
                <span className="text-ink-3">{i.message}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {h.gaps.length > 0 && (
        <Card title="Gaps between statements" description="Balances that the transactions in between don’t explain, usually a missing statement.">
          <ul className="flex flex-col gap-1 text-[13px]">
            {h.gaps.map((g) => (
              <li key={g.accountId + g.from}>
                <Link to={`/accounts/${g.accountId}`} className="font-medium text-accent hover:underline">
                  {g.name}
                </Link>{' '}
                <span className="text-ink-3">
                  {formatDate(g.from)} → {formatDate(g.to)}: <span className="sensitive">{money(g.difference)}</span> unexplained
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {(h.handovers?.length ?? 0) > 0 && <Handovers list={h.handovers!} />}
      {(h.closedHolding?.length ?? 0) > 0 && (
        <Card title="Closed with money still in them" description="These accounts closed with a balance and no successor. The money drops out of your estate the next day without a recorded payment.">
          <ul className="flex flex-col gap-1.5 text-[13px]">
            {h.closedHolding!.map((c) => (
              <li key={c.accountId}>
                <Link to={`/accounts/${c.accountId}`} className="font-medium text-accent hover:underline">
                  {c.name}
                </Link>{' '}
                <span className="text-ink-3">
                  closed on {formatDate(c.closedOn)} {c.balance > 0 ? 'holding' : 'owing'} <span className="sensitive">{money(Math.abs(c.balance))}</span>
                  {c.estimated ? ' (estimated: no statement balance to rest on)' : ''}. Record the money leaving (its closing statement), link the account that carries on from it on that account’s page, or correct its closing date.
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {h.noBalance.length > 0 && (
        <Card title="Accounts without a known balance" description="They have transactions but no statement balance or screenshot, so their balance is estimated from zero.">
          <ul className="flex flex-col gap-1 text-[13px]">
            {h.noBalance.map((a) => (
              <li key={a.accountId}>
                <Link to={`/accounts/${a.accountId}`} className="text-accent hover:underline">
                  {a.name}
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {(h.directorLoans?.length ?? 0) > 0 && (
        <Card title="Director’s loans" description="Check the marked payments and recorded balances behind these figures against the company’s accounts.">
          <ul className="flex flex-col gap-3 text-[13px]">
            {h.directorLoans!.map((d) =>
              d.warnings.map((w) => (
                <li key={`${d.accountId}-${w.kind}`}>
                  <Link to={`/accounts/${d.accountId}`} className="font-medium text-accent hover:underline">
                    {w.title}
                  </Link>
                  <div className="text-ink-2">
                    <PrivateText>{w.detail}</PrivateText>
                  </div>
                </li>
              )),
            )}
          </ul>
        </Card>
      )}
      {(h.marksThatDoNotCount?.length ?? 0) > 0 && (
        <Card title="Marks that count for nothing" description="These company links no longer apply. Until corrected, the payments count as personal spending or income and stay out of the director’s loan.">
          <ul className="flex flex-col gap-2 text-[13px]">
            {h.marksThatDoNotCount!.map((m) => (
              <li key={m.transactionId}>
                <Link to={`/transactions?accounts=${m.accountId}&period=custom&from=${m.date}&to=${m.date}`} className="text-accent hover:underline">
                  {m.description}
                </Link>{' '}
                <span className="text-ink-3">
                  {m.name}, {formatDate(m.date)}
                </span>
                <div className="text-ink-2">{m.problem}</div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {h.stale.length > 0 && (
        <Card title="Stale accounts">
          <ul className="flex flex-col gap-1 text-[13px]">
            {h.stale.map((a) => (
              <li key={a.accountId}>
                <Link to={`/accounts/${a.accountId}`} className="text-accent hover:underline">
                  {a.name}
                </Link>{' '}
                <span className="text-ink-3">last data {a.days} days ago</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card title="Uncategorised">
        <div className="text-[13px] text-ink-2">
          {h.uncategorised} spending or income transactions in the last year have no category.{' '}
          {h.uncategorised > 0 && (
            <Link to="/transactions?categories=uncategorised&period=12m" className="text-accent hover:underline">
              Categorise them
            </Link>
          )}
        </div>
      </Card>
      {h.fscs.length > 0 && (
        <Card title="FSCS exposure" description="Cash held per banking licence against the deposit protection limit" padded={false}>
          <table className={tableClasses.table}>
            <tbody>
              {h.fscs.map((f) => (
                <tr key={f.group}>
                  <td className={tableClasses.td}>{f.institutions.join(' / ')}</td>
                  <td className={cn(tableClasses.td, tableClasses.num)}>
                    <Money value={f.total} decimals={0} />
                  </td>
                  <td className={tableClasses.td}>{f.over ? <StatusBadge status="warn">over <PublicFigure>{money(f.limit, { decimals: 0 })}</PublicFigure></StatusBadge> : <span className="text-ink-3">within limit</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      <div>
        <Button size="sm" icon={<RefreshCw className="size-3.5" />} onClick={() => void q.refetch()}>
          Re-check
        </Button>
      </div>
    </div>
  );
}
