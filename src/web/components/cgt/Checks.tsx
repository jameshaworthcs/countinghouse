// What stops a tax year's gains being complete: each thing the working says, in its own words, and what settles it.

import { CircleAlert, CircleCheck, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import type { CgtProblemView, CgtResponse } from '../../../shared/api';
import type { Account } from '../../../shared/schema';
import { plural } from '../../lib/format';
import { Button, Card, StatusBadge } from '../ui';
import { actionsFor, PROBLEM_TITLES, type CgtAction } from './actions';
import type { Draft } from './kinds';
import { CgtText } from './text';

/** Problems listed before the rest are asked for: a year with many has the ones that leave a gain unknown first. */
const FIRST = 6;
/** Where the focus goes once a record settles the check it was added from, and that check's button with it. */
export const CHECKS_ID = 'cgt-checks';

export function ActionButtons({ actions, onAdd, onRecords }: { actions: CgtAction[]; onAdd: (d: Draft) => void; onRecords: () => void }) {
  if (!actions.length) return null;
  return (
    <div className="no-print mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
      {actions.map((a) =>
        'to' in a ? (
          <Link key={a.label} to={a.to} className="text-[13px] font-medium text-accent hover:underline">
            {a.label}
          </Link>
        ) : (
          <Button key={a.label} size="sm" onClick={() => ('add' in a ? onAdd(a.add) : onRecords())}>
            {a.label}
          </Button>
        ),
      )}
    </div>
  );
}

function Problem({ title, text, unknown, actions, onAdd, onRecords }: { title: string; text: string; unknown: boolean; actions: CgtAction[]; onAdd: (d: Draft) => void; onRecords: () => void }) {
  const Icon = unknown ? CircleAlert : TriangleAlert;
  return (
    <li className="flex gap-3 px-5 py-3.5">
      <Icon className={`mt-0.5 size-4 shrink-0 ${unknown ? 'text-bad-ink' : 'text-warn-ink'}`} aria-hidden />
      <div className="min-w-0">
        <div className="text-sm font-medium text-ink">
          {title}
          <span className="font-normal text-ink-3"> · {unknown ? 'gain not worked out' : 'to check'}</span>
        </div>
        <p className="mt-0.5 max-w-[75ch] text-[13px] [overflow-wrap:anywhere] text-ink-2">
          <CgtText>{text}</CgtText>
        </p>
        <ActionButtons actions={actions} onAdd={onAdd} onRecords={onRecords} />
      </div>
    </li>
  );
}

export function Checks({ v, accounts, onAdd, onRecords }: { v: CgtResponse; accounts: readonly Account[]; onAdd: (d: Draft) => void; onRecords: () => void }) {
  const [all, setAll] = useState(false);
  // What earlier years' losses rest on is in none of the year's problems.
  const losses = v.losses.check;
  const problems: CgtProblemView[] = [...v.problems].sort((a, b) => Number(b.effect === 'unknown') - Number(a.effect === 'unknown'));
  const count = problems.length + (losses ? 1 : 0);
  if (!count) {
    if (!v.summary.disposals) return null;
    return (
      <div id={CHECKS_ID} tabIndex={-1} role="status" className="flex scroll-mt-20 gap-2.5 rounded-lg bg-good-soft px-3.5 py-3 text-[13px] text-ink-2">
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" aria-hidden />
        <p>
          <span className="font-semibold text-ink">Every sale is worked out.</span> Your records show no gap in {v.taxYear.label}. Check each against its contract note.
        </p>
      </div>
    );
  }
  const shown = all ? problems : problems.slice(0, FIRST);
  return (
    <Card
      title={
        <span id={CHECKS_ID} tabIndex={-1} className="scroll-mt-20 rounded">
          Checks
        </span>
      }
      description="What these figures rest on. Settle each, and the year is worked out again."
      actions={<StatusBadge status="warn">{plural(count, 'thing')} to settle</StatusBadge>}
      padded={false}
    >
      <ul className="divide-y divide-line border-t border-line">
        {losses && <Problem title="Losses from earlier years" text={losses} unknown={v.boxes.some((b) => (b.box === '45' || b.box === '47') && b.value === null)} actions={[...(v.losses.years ?? []).map((taxYear): CgtAction => ({ label: `Give ${taxYear}’s gains and losses`, add: { kind: 'year_gains', taxYear } })), { label: 'Add a loss you told HMRC of', add: { kind: 'prior_loss' } }]} onAdd={onAdd} onRecords={onRecords} />}
        {shown.map((p) => (
          <Problem key={`${p.code}|${p.text}`} title={PROBLEM_TITLES[p.code]} text={p.text} unknown={p.effect === 'unknown'} actions={actionsFor(p, v, accounts)} onAdd={onAdd} onRecords={onRecords} />
        ))}
      </ul>
      {problems.length > FIRST && (
        <div className="no-print border-t border-line px-5 py-2">
          <Button size="sm" variant="ghost" onClick={() => setAll((x) => !x)}>
            {all ? 'Show fewer' : `Show the other ${problems.length - FIRST}`}
          </Button>
        </div>
      )}
    </Card>
  );
}
