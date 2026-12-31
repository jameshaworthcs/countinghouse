import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { EnrichGroup, EnrichPreview } from '../../../shared/api';
import { formatDate } from '../../../shared/dates';
import type { Rule } from '../../../shared/schema';
import { CategorySelect } from '../../components/TransactionList';
import { Badge, Button, Callout, Checkbox, Money } from '../../components/ui';
import { api } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn, money } from '../../lib/format';
import { PrivateText, usePrivateTitle } from '../../components/Private';

/** How a category came to be, in words, for the preview of re-applying categorisation. */
const BY_WORDS: Record<string, string> = {
  builtin: 'the app’s own list',
  bank: 'the bank’s category',
  rule: 'your rule',
  transfer: 'a transfer between your accounts',
  agreement: 'an agreement’s schedule',
  ai: 'the reader’s suggestion',
};

/** What you chose for a payment on the preview: a category of yours, or to leave it as it is this time. Absent, it is as proposed. */
type ReapplyChoice = { skip: true } | { category: string };

/** Your choices on the preview, as `POST /enrich` takes them. */
export interface ReapplyBody {
  decided: { id: string; category: string }[];
  skip: string[];
  rules: { name: string; match: Rule['match']; category: string }[];
}

const PROPOSED = '@proposed';
const SKIP = '@skip';
const MIXED = '@mixed';

/** A rule's match in words: "the description holds “X”, money out". */
function ruleWords(m: Rule['match']): string {
  const what = m.field === 'payee' ? `the payee is “${m.value}”` : `the description holds “${m.value}”`;
  return `${what}${m.direction === 'in' ? ', money in' : m.direction === 'out' ? ', money out' : ''}`;
}

/**
 * What re-applying categorisation would change, before anything is written. Each group opens to its
 * payments by payee; any of them can be left as it is this time, or given a category of yours, which
 * re-applying never changes again. Your own categories are never in it.
 */
export function ReapplyPreview({ preview, applying, error, onApply, onCancel }: { preview: EnrichPreview; applying: boolean; error: string | undefined; onApply: (body: ReapplyBody) => void; onCancel: () => void }) {
  const { cats, accountName } = useAppData();
  const [choices, setChoices] = useState<Record<string, ReapplyChoice>>({});
  const [always, setAlways] = useState<Record<string, boolean>>({});
  // Linked transfers whose payee is to take the name of the account they are linked with, and payments to gain a tag: any can be left.
  const [leave, setLeave] = useState<Record<string, boolean>>({});
  const leaveAs = (ids: string[], v: boolean) => setLeave((cur) => ({ ...cur, ...Object.fromEntries(ids.map((id) => [id, v])) }));
  const nothing = !preview.groups.length && !preview.transfersLinked && !preview.payeesTidied && !preview.accountPayees.length && !preview.tagged.length;
  // Every payment that would gain a tag, as applying counts them: those whose category changes too, and those that keep it.
  const taggedCount = preview.tagged.length + preview.groups.flatMap((g) => g.payees.flatMap((p) => p.rows)).filter((r) => r.tags).length;
  const label = (g: EnrichGroup) => `${g.from ? cats.path(g.from) : 'Uncategorised'} → ${g.to ? cats.path(g.to) : 'Uncategorised'}`;
  const choose = (ids: string[], value: string | undefined) =>
    setChoices((cur) => {
      const next = { ...cur };
      for (const id of ids) {
        if (!value || value === PROPOSED) delete next[id];
        else next[id] = value === SKIP ? { skip: true } : { category: value };
      }
      return next;
    });
  const valueOf = (id: string) => {
    const c = choices[id];
    return !c ? PROPOSED : 'skip' in c ? SKIP : c.category;
  };
  const payeeKey = (g: EnrichGroup, payee: string) => `${g.from ?? ''}|${g.to ?? ''}|${g.by ?? ''}|${payee}`;

  const rows = preview.groups.flatMap((g) => g.payees.flatMap((p) => p.rows));
  const decided = rows.flatMap((r) => {
    const c = choices[r.id];
    return c && 'category' in c ? [{ id: r.id, category: c.category }] : [];
  });
  const skip = [
    ...rows.filter((r) => {
      const c = choices[r.id];
      return c && 'skip' in c;
    }).map((r) => r.id),
    // One can be in both lists.
    ...new Set([...preview.accountPayees, ...preview.tagged].filter((r) => leave[r.id]).map((r) => r.id)),
  ];
  const rules = preview.groups.flatMap((g) =>
    g.payees.flatMap((p) => {
      const value = new Set(p.rows.map((r) => valueOf(r.id)));
      const category = value.size === 1 ? [...value][0]! : undefined;
      if (!always[payeeKey(g, p.payee)] || !p.match || !category || category === PROPOSED || category === SKIP) return [];
      return [{ name: `${p.payee} → ${cats.name(category)}`, match: p.match, category }];
    }),
  );
  const asProposed = new Set([...rows, ...preview.accountPayees, ...preview.tagged].map((r) => r.id)).size - decided.length - skip.length;

  return (
    <div className="border-t border-line bg-panel-2 px-5 py-4">
      <div className="mb-1 text-sm font-medium text-ink">{nothing ? 'Nothing would change' : 'Re-applying would change'}</div>
      {!nothing && (
        <p className="mb-3 text-[13px] text-ink-3">
          {preview.recategorised} row{preview.recategorised === 1 ? '' : 's'} recategorised
          {preview.transfersLinked ? `, ${preview.transfersLinked} transfer${preview.transfersLinked === 1 ? '' : 's'} linked` : ''}
          {preview.payeesTidied ? `, ${preview.payeesTidied} payee${preview.payeesTidied === 1 ? '' : 's'} tidied` : ''}
          {preview.accountPayees.length ? `, ${preview.accountPayees.length} transfer${preview.accountPayees.length === 1 ? '' : 's'} named for the account ${preview.accountPayees.length === 1 ? 'it is' : 'they are'} linked with` : ''}
          {taggedCount ? `, ${taggedCount} payment${taggedCount === 1 ? '' : 's'} tagged${keptWords(preview.tagged.length, taggedCount)}` : ''}. Nothing has changed yet. Open a group to see its payments and change any you disagree with: a category you choose is yours, and
          re-applying never changes it again; “Leave as it is” skips a payment this time. Categories you set yourself are never in this list.
        </p>
      )}
      {preview.groups.length > 0 && (
        <ul className="mb-3 flex flex-col gap-2">
          {preview.groups.map((g) => (
            <ReapplyGroup key={`${g.from}|${g.to}|${g.by}`} group={g} label={label(g)} valueOf={valueOf} choose={choose} always={(p) => always[payeeKey(g, p)] ?? false} setAlways={(p, v) => setAlways((cur) => ({ ...cur, [payeeKey(g, p)]: v }))} />
          ))}
        </ul>
      )}
      {preview.accountPayees.length > 0 && (
        <div className="mb-3 rounded-lg border border-line bg-panel text-[13px]">
          <div className="px-3 py-2">
            <div className="font-medium text-ink">Transfers that name the wrong one of your accounts</div>
            <div className="text-[12px] text-ink-3">The payee will change to the name of the linked account.</div>
          </div>
          <ul className="divide-y divide-line border-t border-line">
            {preview.accountPayees.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
                <div className="min-w-0">
                  <div className="text-ink-2">
                    {formatDate(r.date)} · {accountName(r.accountId)} · <Money value={r.amount} currency={r.currency} className="tabular" />
                  </div>
                  <div className="text-[12px] text-ink-3">
                    <PrivateText>{r.from ?? 'no payee'}</PrivateText> → <span className="text-ink"><PrivateText>{r.to}</PrivateText></span>
                  </div>
                </div>
                <Checkbox label="Leave as it is" checked={leave[r.id] ?? false} onChange={(v) => leaveAs([r.id], v)} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.tagged.length > 0 && <ReapplyTags rows={preview.tagged} leave={leave} setLeave={leaveAs} />}
      {error && <Callout tone="bad" className="mb-3">{error}</Callout>}
      <div className="flex flex-wrap items-center gap-2">
        {!nothing && (
          <Button variant="primary" size="sm" loading={applying} onClick={() => onApply({ decided, skip, rules })}>
            Apply these changes
          </Button>
        )}
        <Button size="sm" onClick={onCancel}>
          {nothing ? 'Close' : 'Cancel'}
        </Button>
        {(decided.length > 0 || skip.length > 0) && (
          <span className="text-[12px] text-ink-3">
            {[`${asProposed} as proposed`, decided.length && `${decided.length} with your category`, skip.length && `${skip.length} left as ${skip.length === 1 ? 'it is' : 'they are'}`, rules.length && `${rules.length} rule${rules.length === 1 ? '' : 's'} to make`].filter(Boolean).join(', ')}
          </span>
        )}
      </div>
    </div>
  );
}

/** Tags in words: "tag gift-aid", "tags work, travel". */
const tagWords = (tags: string[]) => `tag${tags.length === 1 ? '' : 's'} ${tags.join(', ')}`;
/** How many of the payments tagged keep their category, for after their count: nothing when none does. */
const keptWords = (kept: number, all: number) => (!kept ? '' : ` (${kept < all ? `${kept} ` : all === 1 ? '' : all === 2 ? 'both ' : 'all '}with no change of category)`);
/** With more payments than this, their list starts closed. */
const TAGGED_OPEN = 10;

/** Payments that keep their category and would gain a tag from your rules: each, or all of them, can be left as they are. */
function ReapplyTags({ rows, leave, setLeave }: { rows: EnrichPreview['tagged']; leave: Record<string, boolean>; setLeave: (ids: string[], v: boolean) => void }) {
  const { accountName } = useAppData();
  const hide = usePrivateTitle();
  const [open, setOpen] = useState(rows.length <= TAGGED_OPEN);
  const counts = new Map<string, number>();
  for (const tag of rows.flatMap((r) => r.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return (
    <div className="mb-3 rounded-lg border border-line bg-panel text-[13px]">
      <div className="px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <div className="font-medium text-ink">Payments that would gain a tag and keep their category</div>
          {rows.length > 1 && <Checkbox label="Leave all as they are" checked={rows.every((r) => leave[r.id])} onChange={(v) => setLeave(rows.map((r) => r.id), v)} />}
        </div>
        <div className="text-[12px] text-ink-3">
          By your rules: <PrivateText>{[...counts].map(([tag, count]) => `${tag} (${count})`).join(', ')}</PrivateText>.
          {[...counts.keys()].some((tag) => tag.toLowerCase() === 'gift-aid') && ' Charity payments tagged gift-aid count as Gift Aid in Self Assessment.'}
        </div>
        <button type="button" className="mt-1 inline-flex items-center gap-1 text-[13px] text-accent hover:underline" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {open ? 'Hide the payments' : `Show the ${rows.length === 1 ? 'payment' : `${rows.length} payments`}`}
        </button>
      </div>
      {open && (
        <ul className="divide-y divide-line border-t border-line">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2">
              <div className="min-w-0">
                <div className="truncate text-ink-2" title={hide(r.description)}>
                  <PrivateText>{r.description}</PrivateText>
                </div>
                <div className="text-[12px] text-ink-3">
                  {formatDate(r.date)} · {accountName(r.accountId)} · <Money value={r.amount} currency={r.currency} className="tabular" /> · adds the <span className="text-ink"><PrivateText>{tagWords(r.tags)}</PrivateText></span>
                </div>
              </div>
              <Checkbox label="Leave as it is" checked={leave[r.id] ?? false} onChange={(v) => setLeave([r.id], v)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ReapplyGroup({
  group: g,
  label,
  valueOf,
  choose,
  always,
  setAlways,
}: {
  group: EnrichGroup;
  label: string;
  valueOf: (id: string) => string;
  choose: (ids: string[], value: string | undefined) => void;
  always: (payee: string) => boolean;
  setAlways: (payee: string, v: boolean) => void;
}) {
  const { cats } = useAppData();
  const [open, setOpen] = useState(false);
  const ids = g.payees.flatMap((p) => p.rows.map((r) => r.id));
  const changed = ids.filter((id) => valueOf(id) !== PROPOSED).length;
  const named = g.payees.slice(0, 8).map((p) => `${p.payee} (${p.count})`).join(', ') + (g.payees.length > 8 ? `, and ${g.payees.length - 8} more` : '');
  return (
    <li className="rounded-lg border border-line bg-panel text-[13px]">
      <div className="px-3 py-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <span className="font-medium text-ink">{label}</span>
          <span className="tabular text-ink-2">
            {g.count} row{g.count === 1 ? '' : 's'} · <Money value={g.amount} />
          </span>
        </div>
        <div className="text-[12px] text-ink-3">
          {g.to ? `by ${BY_WORDS[g.by ?? ''] ?? 'the app'}` : 'nothing gives it one now'}: <PrivateText>{named}</PrivateText>
        </div>
        <button type="button" className="mt-1 inline-flex items-center gap-1 text-[13px] text-accent hover:underline" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
          {open ? 'Hide the payments' : `Show the ${g.count === 1 ? 'payment' : `${g.count} payments`}`}
          {changed > 0 && <Badge tone="accent">{changed} changed by you</Badge>}
        </button>
      </div>
      {open && (
        <div className="border-t border-line">
          {g.payees.map((p) => (
            <ReapplyPayee key={p.payee} group={g} payee={p} valueOf={valueOf} choose={choose} always={always(p.payee)} setAlways={(v) => setAlways(p.payee, v)} cats={cats} />
          ))}
        </div>
      )}
    </li>
  );
}

export function ReapplyPayee({
  group: g,
  payee: p,
  valueOf,
  choose,
  always,
  setAlways,
  cats,
}: {
  group: EnrichGroup;
  payee: EnrichGroup['payees'][number];
  valueOf: (id: string) => string;
  choose: (ids: string[], value: string | undefined) => void;
  always: boolean;
  setAlways: (v: boolean) => void;
  cats: ReturnType<typeof useAppData>['cats'];
}) {
  const { accountName } = useAppData();
  const hide = usePrivateTitle();
  const ids = p.rows.map((r) => r.id);
  const values = new Set(ids.map(valueOf));
  const all = values.size === 1 ? [...values][0]! : MIXED;
  const mine = all !== MIXED && all !== PROPOSED && all !== SKIP ? all : undefined;
  const direction = p.rows.every((r) => r.amount >= 0) ? 'in' : p.rows.every((r) => r.amount < 0) ? 'out' : undefined;
  const leading = (forAll: boolean) => [
    { value: PROPOSED, label: `As proposed: ${g.to ? cats.name(g.to) : 'uncategorised'}` },
    { value: SKIP, label: `Leave as it is: ${g.from ? cats.name(g.from) : 'uncategorised'}` },
    ...(forAll && all === MIXED ? [{ value: MIXED, label: 'Some of each', disabled: true }] : []),
  ];
  // How many payments the rule would match in all, once "always" is ticked.
  const [reach, setReach] = useState<number | null>(null);
  useEffect(() => {
    if (!always || !p.match) return setReach(null);
    let live = true;
    void api<{ count: number }>('/rules/preview', { body: { enabled: true, priority: 100, match: p.match, set: {} } })
      .then((r) => live && setReach(r.count))
      .catch(() => live && setReach(null));
    return () => {
      live = false;
    };
  }, [always, p.match]);
  return (
    <div className="border-b border-line px-3 py-2 last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0">
          <div className="truncate font-medium text-ink"><PrivateText>{p.payee}</PrivateText></div>
          <div className="text-[12px] text-ink-3">
            {p.count} payment{p.count === 1 ? '' : 's'} · <Money value={p.amount} />
          </div>
        </div>
        {p.rows.length > 1 && (
          <label className="flex w-full items-center gap-2 sm:w-auto">
            <span className="shrink-0 text-[12px] text-ink-3">All {p.count}</span>
            <CategorySelect value={all} onChange={(v) => choose(ids, v)} allowEmpty={false} leading={leading(true)} direction={direction} className="h-8 w-full text-[13px] sm:w-72" ariaLabel={hide(`All ${p.count} from ${p.payee}`)} />
          </label>
        )}
      </div>
      {mine && p.match && (
        <div className="mt-1.5">
          <Checkbox checked={always} onChange={setAlways} label={<PrivateText>{`Always: a rule (${ruleWords(p.match)})${always && reach !== null ? `, which matches ${reach} payment${reach === 1 ? '' : 's'} in all` : ''}`}</PrivateText>} />
        </div>
      )}
      <ul className="mt-1.5 flex flex-col gap-1.5">
        {p.rows.map((r) => (
          <li key={r.id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[1fr_auto_18rem]">
            <div className="min-w-0 text-[13px]">
              <div className="truncate text-ink-2" title={hide(r.description)}>
                <PrivateText>{r.description}</PrivateText>
              </div>
              <div className="text-[12px] text-ink-3">
                {formatDate(r.date)} · {accountName(r.accountId)}
                {r.tags && <PrivateText>{` · adds the ${tagWords(r.tags)}`}</PrivateText>}
              </div>
            </div>
            <Money value={r.amount} currency={r.currency} className={cn('tabular text-[13px]', r.amount > 0 ? 'text-good-ink' : 'text-ink')} />
            <div className="col-span-2 sm:col-span-1">
              <CategorySelect value={valueOf(r.id)} onChange={(v) => choose([r.id], v)} allowEmpty={false} leading={leading(false)} direction={r.amount >= 0 ? 'in' : 'out'} className="h-8 w-full text-[13px]" ariaLabel={hide(`${formatDate(r.date)} ${money(r.amount, { currency: r.currency })}`)} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
