import { ArrowLeftRight, Building2, ExternalLink, FilePlus2, FileText, History, Link2, PencilLine, StickyNote, Tag, Wand2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { CompanyView } from '../../shared/api';
import { ACCOUNT_TYPE_META, balanceModeOf } from '../../shared/accounts';
import { COMPANY_MARK_LABELS, markCounts, movesDirectorLoan, type MarkContext } from '../../shared/company';
import { describeDifference, fieldsInWords } from '../../shared/detail';
import { parseAmount } from '../../shared/money';
import { COMPANY_MARKS } from '../../shared/enums';
import type { CompanyMarkKind, Rule, Transaction } from '../../shared/schema';
import { api, useApi, useApiMutation } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, formatDate, money } from '../lib/format';
import { PrivateText } from './Private';
import { AmountInput, Badge, Button, Callout, Dialog, Drawer, Field, Input, KeyValue, Money, Select, Textarea, useToast } from './ui';
import { ReceiptsSection, SplitSection, type SplitLineDraft } from './SplitReceipts';
import { EarmarkSection } from './Earmarks';

/**
 * A category to choose. For money in (`direction: "in"`) the income categories come first: a gift to
 * you is Gifts received, and Gifts, further down, is spending.
 */
export function CategorySelect({
  value,
  onChange,
  allowEmpty = true,
  className,
  placeholder = 'Uncategorised',
  id,
  direction,
  leading,
  ariaLabel,
}: {
  value: string | undefined;
  onChange: (v: string | undefined) => void;
  allowEmpty?: boolean;
  className?: string;
  placeholder?: string;
  id?: string;
  direction?: 'in' | 'out' | undefined;
  /** Choices above the categories, with values no category has ("@proposed"). */
  leading?: { value: string; label: string; disabled?: boolean }[];
  ariaLabel?: string;
}) {
  const { cats } = useAppData();
  const shown = cats.groups().filter((g) => !g.hidden);
  const income = (id: string) => cats.kindOf(id) === 'income';
  const groups = direction === 'in' ? [...shown.filter((g) => income(g.id)), ...shown.filter((g) => !income(g.id))] : shown;
  return (
    <Select id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)} className={className} aria-label={ariaLabel}>
      {allowEmpty && <option value="">{placeholder}</option>}
      {leading?.map((o) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>
          {o.label}
        </option>
      ))}
      {groups.map((g) => {
        const children = cats.children(g.id).filter((c) => !c.hidden);
        return (
          <optgroup key={g.id} label={g.name}>
            {children.length === 0 && <option value={g.id}>{g.name}</option>}
            {children.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </optgroup>
        );
      })}
    </Select>
  );
}

/** What a spending category means for money in: money back, lowering that spending, not income. */
export function moneyBackHint(cats: ReturnType<typeof useAppData>['cats'], amount: number, category: string | undefined): string | undefined {
  if (amount <= 0 || !category || cats.kindOf(category) !== 'expense') return undefined;
  const gift = category === 'gifts' && cats.get('gifts-received') ? ` A gift to you goes in ${cats.name('gifts-received')}.` : '';
  return `Money in here counts as money back: it lowers your ${cats.name(category)} spending, and isn’t income.${gift}`;
}

export function categoryBadge(t: Transaction, name: string, marks: MarkContext): ReactNode {
  // Paid for your company, or lent to it or repaid by it: not your spending or income, whatever its category.
  if (movesDirectorLoan(t, marks)) return <Badge tone="accent" icon={<Building2 className="size-3" />}>{COMPANY_MARK_LABELS[t.company!.as]}</Badge>;
  if (t.splits?.length && !t.transferGroup) return <Badge tone="neutral">Split: {t.splits.length} categories</Badge>;
  if (!t.category) return <Badge tone="warn">Uncategorised</Badge>;
  return (
    <Badge tone={t.transferGroup ? 'accent' : 'neutral'} icon={t.transferGroup ? <ArrowLeftRight className="size-3" /> : undefined}>
      {name}
    </Badge>
  );
}

/** The companies you hold shares in (companies.json): what a payment of yours can be marked as money with. */
export function useCompanies() {
  return useApi<CompanyView[]>(['companies'], '/companies');
}

/** A mark's value in a select: `<company>|<as>`, or '' for none. */
export const markValue = (m: { id: string; as: CompanyMarkKind } | undefined | null) => (m ? `${m.id}|${m.as}` : '');
export const parseMark = (v: string): { id: string; as: CompanyMarkKind } | null => {
  const [id, as] = v.split('|');
  return id && as && (COMPANY_MARKS as readonly string[]).includes(as) ? { id, as: as as CompanyMarkKind } : null;
};

/** What it says, beside the choice: paid for and loans are not spending or income; pay and dividends are. */
export const COMPANY_MARK_HINT = 'Paid for the company, or lent to it or paid back by it: not your spending or income, it moves your director’s loan. Pay and dividends stay your income.';

/**
 * Choose what a payment was to a company of yours. Pay and dividends are offered only for money in
 * (`amount` > 0); `amount` undefined offers every one (several payments at once).
 */
export function CompanyMarkSelect({ value, onChange, amount, companies, id, placeholder = 'Not with a company of yours', ariaLabel, only }: { value: string; onChange: (v: string) => void; amount: number | undefined; companies: CompanyView[]; id?: string; placeholder?: string; ariaLabel?: string; only?: readonly CompanyMarkKind[] }) {
  const kinds = COMPANY_MARKS.filter((k) => (amount === undefined || amount > 0 || (k !== 'pay' && k !== 'dividend')) && (!only || only.includes(k)));
  return (
    <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>
      <option value="">{placeholder}</option>
      {companies.map((c) => (
        <optgroup key={c.company.id} label={c.company.name}>
          {kinds.map((k) => (
            <option key={k} value={markValue({ id: c.company.id, as: k })}>
              {COMPANY_MARK_LABELS[k]}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  );
}

/**
 * Where a payment's mark is judged on the web, as the server judges it (shared/company.ts,
 * `markCounts`): your accounts, a company's, and the companies you hold shares in.
 */
export function useMarkContext(): MarkContext {
  const { anyAccount } = useAppData();
  const companies = useCompanies();
  return { account: (id) => anyAccount(id), company: (id) => companies.data?.find((c) => c.company.id === id)?.company };
}

/** What notes are for, beside tags: said wherever you write either. */
export const NOTES_HINT = 'Free text for you: what it was, who it was for. Search finds it; nothing groups by it.';
export const TAGS_HINT = 'Short labels to group and filter by, e.g. holiday-2026. Click one in the list to see everything with it. Gift Aided donations tagged “gift-aid” go to Self Assessment.';

export const TAG_LIST_ID = 'tags-in-use';

/** The tags already in use, offered as you type one (an `<input list={TAG_LIST_ID}>`). */
export function TagOptions() {
  const tags = useApi<{ tags: { tag: string; count: number }[] }>(['transactions', 'tags'], '/transactions/tags');
  return (
    <datalist id={TAG_LIST_ID}>
      {(tags.data?.tags ?? []).map((t) => (
        <option key={t.tag} value={t.tag}>
          {t.count === 1 ? '1 transaction' : `${t.count} transactions`}
        </option>
      ))}
    </datalist>
  );
}

/**
 * Write a note on one transaction, or on several at once: added to each one's notes on a line of
 * its own, or replacing them (shared/annotations.ts).
 */
export function NoteDialog({ txs, onClose, onDone }: { txs: Transaction[]; onClose: () => void; onDone?: () => void }) {
  const toast = useToast();
  const single = txs.length === 1 ? txs[0] : undefined;
  const withNotes = txs.filter((t) => t.notes).length;
  const [text, setText] = useState(single?.notes ?? '');
  const [mode, setMode] = useState<'add' | 'replace'>('add');
  const save = useApiMutation(
    () =>
      single
        ? api(`/transactions/${single.id}`, { method: 'PATCH', body: { notes: text.trim() || null } })
        : api<{ updated: number }>('/transactions/bulk', { body: { ids: txs.map((t) => t.id), ...(mode === 'add' ? { appendNotes: text.trim() } : { notes: text.trim() }) } }),
    {
      onSuccess: () => {
        toast({ tone: 'good', text: single ? (text.trim() ? 'Note saved' : 'Note taken away') : `Note ${mode === 'add' ? 'added to' : 'set on'} ${txs.length} transactions` });
        onDone?.();
        onClose();
      },
    },
  );
  const empty = !text.trim();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={single ? `Note on ${single.payee ?? single.description}` : `Note on ${txs.length} transactions`}
      description={NOTES_HINT}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} disabled={!single && mode === 'add' && empty} onClick={() => save.mutate(undefined)}>
            {single || mode === 'add' || !empty ? 'Save' : 'Take their notes away'}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(undefined);
        }}
      >
        {!single && (
          <Field label="Their notes" hint={withNotes ? `${withNotes} of them ${withNotes === 1 ? 'has' : 'have'} notes already.` : 'None of them has a note yet.'}>
            <Select value={mode} onChange={(e) => setMode(e.target.value as 'add' | 'replace')}>
              <option value="add">Add this to each one’s notes</option>
              <option value="replace">Replace each one’s notes with this</option>
            </Select>
          </Field>
        )}
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          autoFocus
          aria-label="Note"
          placeholder="e.g. Shared with Sam: they paid me back half"
          onKeyDown={(e) => {
            // Ctrl/⌘+Enter saves, as in most note boxes; Enter alone is a new line.
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              save.mutate(undefined);
            }
          }}
        />
        <p className="text-[12px] text-ink-3">Ctrl/⌘ + Enter saves.</p>
        {save.error && <Callout tone="bad">{save.error.message}</Callout>}
      </form>
    </Dialog>
  );
}

/** Compact list of transactions; each row opens the detail drawer. */
export function TransactionList({ items, compact = false, showAccount = true }: { items: Transaction[]; compact?: boolean; showAccount?: boolean }) {
  const { cats, accountName } = useAppData();
  const marks = useMarkContext();
  const [open, setOpen] = useState<Transaction | null>(null);
  return (
    <>
      <ul className="divide-y divide-line">
        {items.map((t) => (
          <li key={t.id}>
            <button type="button" onClick={() => setOpen(t)} className={cn('flex w-full items-center gap-3 px-5 text-left hover:bg-panel-2', compact ? 'py-2' : 'py-2.5')}>
              <div className="w-16 shrink-0 text-xs leading-tight text-ink-3 tabular-nums">
                {formatDate(t.date, { year: false })}
                {t.transactionDate && t.transactionDate !== t.date && (
                  <div className="text-xs text-ink-3 tabular-nums" title={`Made on ${formatDate(t.transactionDate)}; it posted on ${formatDate(t.date)}`}>
                    made {formatDate(t.transactionDate, { year: false })}
                  </div>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-medium text-ink">{t.payee ?? t.description}</div>
                <div className="truncate text-xs text-ink-3">
                  {showAccount && <span>{accountName(t.accountId)} · </span>}
                  {movesDirectorLoan(t, marks) ? COMPANY_MARK_LABELS[t.company!.as] : cats.name(t.category)}
                  {t.notes && <StickyNote className="ml-1 inline size-3" aria-label="Has notes" />}
                </div>
              </div>
              <Money value={t.amount} currency={t.currency} className={cn('shrink-0 text-sm font-medium', t.amount > 0 ? 'text-good-ink' : 'text-ink')} />
            </button>
          </li>
        ))}
      </ul>
      {open && <TransactionDrawer tx={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function RuleFromTransaction({ tx, category, onDone }: { tx: Transaction; category: string | undefined; onDone: () => void }) {
  const toast = useToast();
  const similar = useApi<{ count: number; differentCategory: number; suggestedMatch: string }>(['similar', tx.id], `/transactions/${tx.id}/similar`);
  const [value, setValue] = useState<string | null>(null);
  const match = value ?? similar.data?.suggestedMatch ?? '';
  const create = useApiMutation(
    () =>
      api<{ rule: Rule; result: { recategorised: number } | null }>('/rules', {
        body: {
          name: `${match} → ${category}`,
          enabled: true,
          priority: 100,
          match: { field: tx.payee && match === tx.payee ? 'payee' : 'description', op: 'contains', value: match, caseSensitive: false },
          set: { category, ...(tx.payee ? { payee: tx.payee } : {}) },
          apply: true,
        },
      }),
    {
      onSuccess: (r) => {
        toast({ tone: 'good', text: `Rule created; ${r.result?.recategorised ?? 0} transactions updated` });
        onDone();
      },
    },
  );
  if (!category || !similar.data) return null;
  return (
    <div className="border-t border-line pt-4">
      <div className="mb-2 flex items-center gap-2 text-[13px] font-medium text-ink">
        <Wand2 className="size-4 text-accent" /> Always categorise like this?
      </div>
      <p className="mb-2 text-[13px] text-ink-3">
        {similar.data.count} other transaction{similar.data.count === 1 ? '' : 's'} look similar{similar.data.differentCategory ? `; ${similar.data.differentCategory} would change` : ''}. A rule applies to history and future imports (your manual edits are kept).
      </p>
      <div className="flex gap-2">
        <Input value={match} onChange={(e) => setValue(e.target.value)} aria-label="Match text" />
        <Button variant="primary" loading={create.isPending} onClick={() => create.mutate(undefined)} disabled={!match.trim()}>
          Create rule
        </Button>
      </div>
      {create.error && <div className="mt-2 text-[12px] text-bad-ink">{create.error.message}</div>}
    </div>
  );
}

/** Who or what gave a payment its category, in words. */
const CATEGORISED_BY: Record<NonNullable<Transaction['categorisedBy']>, string> = {
  user: 'you',
  rule: 'a rule of yours',
  builtin: 'the app’s list of known merchants',
  bank: 'the bank’s own category',
  ai: 'an agent',
  transfer: 'its link as a transfer',
  agreement: 'an agreement it is part of',
};

/** A payment, to look at and to edit. Given another payment it starts afresh: nothing typed or saved for one is ever sent to another. */
export function TransactionDrawer({ tx, onClose }: { tx: Transaction; onClose: () => void }) {
  return <TransactionDrawerBody key={tx.id} tx={tx} onClose={onClose} />;
}

function TransactionDrawerBody({ tx: opened, onClose }: { tx: Transaction; onClose: () => void }) {
  // As it was last saved here: what a save changes is worked out from this, never from the row that was opened.
  const [saved, setSaved] = useState<Transaction | null>(null);
  const tx = saved ?? opened;
  const { cats, accountName, accountsById } = useAppData();
  const toast = useToast();
  const companies = useCompanies();
  const marks = useMarkContext();
  // A row of yours on an account that moves with its rows can be marked (never a company's, a market account's or a director's loan's).
  const own = accountsById.get(tx.accountId);
  const markable = Boolean(own && balanceModeOf(own) === 'ledger' && !ACCOUNT_TYPE_META[own.type].derived);
  const [payee, setPayee] = useState(tx.payee ?? '');
  const [category, setCategory] = useState(tx.category);
  const [mark, setMark] = useState(markValue(tx.company));
  const chosen = parseMark(mark);
  const movesLoan = chosen?.as === 'paid-for' || chosen?.as === 'loan';
  const [notes, setNotes] = useState(tx.notes ?? '');
  const [tags, setTags] = useState((tx.tags ?? []).join(', '));
  const [showRule, setShowRule] = useState(false);
  const [proposal, setProposal] = useState<SplitLineDraft[] | null>(null);
  const save = useApiMutation(
    () =>
      api<Transaction>(`/transactions/${tx.id}`, {
        method: 'PATCH',
        body: {
          // Only a changed payee is sent: sending it marks it as yours, and enrichment then leaves it alone.
          ...(payee.trim() !== (tx.payee ?? '') ? { payee: payee.trim() || null } : {}),
          ...(category !== tx.category ? { category: category ?? null } : {}),
          // Only a changed mark is sent: it becomes yours.
          ...(mark !== markValue(tx.company) ? { company: parseMark(mark) } : {}),
          notes: notes.trim() || null,
          tags: tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        },
      }),
    {
      onSuccess: (updated) => {
        toast({ tone: 'good', text: 'Saved' });
        setSaved(updated);
        if (category && category !== tx.category) setShowRule(true);
        else onClose();
      },
    },
  );
  const other = tx.counterpartyAccountId ? accountsById.get(tx.counterpartyAccountId) : undefined;
  const detail: [ReactNode, ReactNode][] = [
    ['Date', `${formatDate(tx.date)}${tx.time ? ` ${tx.time}` : ''}${tx.transactionDate ? ` (made ${formatDate(tx.transactionDate)}${tx.transactionTime ? ` at ${tx.transactionTime.slice(0, 5)}` : ''})` : ''}`],
    ['Account', <Link to={`/accounts/${tx.accountId}`} className="text-accent hover:underline">{accountName(tx.accountId)}</Link>],
    ['Description', <span className="font-mono text-[12px]">{tx.description}</span>],
  ];
  if (tx.type) detail.push(['Type', tx.type]);
  if (tx.reference) detail.push(['Reference', tx.reference]);
  if (tx.counterpartyName) detail.push(['Counterparty', tx.counterpartyName]);
  if (tx.place) detail.push(['Where', tx.place]);
  if (tx.merchant && Object.keys(tx.merchant).length) detail.push([tx.place ? 'Merchant, as printed' : 'Merchant', Object.values(tx.merchant).filter((v) => typeof v === 'string').join(' · ')]);
  if (tx.bankCategory) detail.push(["Bank's category", tx.bankCategory]);
  if (tx.original) detail.push(['Original amount', <Money value={tx.original.amount} currency={tx.original.currency} />]);
  if (tx.fee) detail.push(['Fee', <Money value={tx.fee} currency={tx.currency} />]);
  if (tx.balanceAfter !== undefined) detail.push(['Balance after', <Money value={tx.balanceAfter} currency={tx.currency} />]);
  if (tx.cardLast4) detail.push(['Card', `•••• ${tx.cardLast4}`]);
  if (tx.sourceId) detail.push(['Bank id', <span className="font-mono text-[12px]">{tx.sourceId}</span>]);
  if (other) detail.push(['Transfer with', <Link to={`/accounts/${other.id}`} className="inline-flex items-center gap-1 text-accent hover:underline"><Link2 className="size-3.5" />{other.name}</Link>]);
  detail.push(['Categorised by', tx.categorisedBy ? CATEGORISED_BY[tx.categorisedBy] : 'nothing yet']);

  return (
    <Drawer open onOpenChange={(o) => !o && onClose()} title={tx.payee ?? tx.description}>
      <div className="flex flex-col gap-5">
        <div>
          <Money value={tx.amount} currency={tx.currency} className={cn('text-[22px] font-semibold tracking-tight', tx.amount > 0 ? 'text-good-ink' : 'text-ink')} />
          <div className="mt-1">{categoryBadge(tx, cats.path(tx.category), marks)}</div>
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(undefined);
          }}
        >
          <Field label="Payee" hint={tx.payeeSetBy === 'user' ? 'Set by you: rules and re-running enrichment leave it alone.' : undefined}>
            <Input value={payee} onChange={(e) => setPayee(e.target.value)} />
          </Field>
          <Field label="Category" hint={movesLoan ? 'Kept for the company’s books later; while it is marked as money with your company it counts in none of your spending or income.' : moneyBackHint(cats, tx.amount, category)}>
            <CategorySelect value={category} onChange={setCategory} direction={tx.amount > 0 ? 'in' : 'out'} />
          </Field>
          {/* Your own rows only (a company's own account's rows are its own), and never a transfer between your accounts. */}
          {/* Your own rows on an account that moves with its rows; a mark already there (one that may no longer count) always shows. */}
          {(markable || tx.company) && (companies.data?.length || tx.company) ? (
            <Field
              label="Your company"
              hint={
                tx.company && !markCounts(tx, marks)
                  ? 'This mark no longer fits the payment, so it counts for nothing: take it away or change it.'
                  : !markable
                    ? 'On an account valued at market, a payment is not marked: mark it on the account the money left or arrived in.'
                    : tx.transferGroup
                      ? 'Linked as a transfer between your accounts: unlink it before marking it as money with your company.'
                      : tx.company?.setBy === 'agent'
                        ? `${COMPANY_MARK_HINT} Marked by a proposal you applied; saving a change makes it yours.`
                        : COMPANY_MARK_HINT
              }
            >
              <CompanyMarkSelect value={mark} onChange={setMark} amount={tx.amount} companies={companies.data ?? []} ariaLabel="Your company" />
            </Field>
          ) : null}
          <Field label="Notes" hint={NOTES_HINT}>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} placeholder="e.g. Dinner with Sam; they paid me back half" />
          </Field>
          <Field label="Tags" hint={<>{TAGS_HINT} Comma separated.</>}>
            <Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="e.g. holiday-2026, gift-aid" list={TAG_LIST_ID} />
          </Field>
          <TagOptions />
          {save.error && <Callout tone="bad">{save.error.message}</Callout>}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={save.isPending}>
              Save
            </Button>
          </div>
        </form>
        {showRule && <RuleFromTransaction tx={tx} category={category} onDone={onClose} />}
        <SplitSection tx={tx} proposal={proposal} onProposalUsed={() => setProposal(null)} onSaved={setSaved} />
        <ReceiptsSection tx={tx} onPropose={setProposal} />
        <EarmarkSection tx={tx} />
        <section>
          <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
            <Tag className="size-4 text-ink-3" /> Source details
          </h3>
          <KeyValue items={detail} />
        </section>
        {tx.corrections?.length ? <CorrectionTrail tx={tx} /> : null}
        {tx.seenIn?.length ? <SeenInTrail tx={tx} /> : null}
        <CorrectSource tx={tx} onDone={onClose} />
        {tx.raw && <OriginalRow raw={tx.raw} />}
        {tx.source.importId && (
          <div className="flex flex-wrap gap-2 text-[13px]">
            <Link to={`/import/${tx.source.importId}`} className="inline-flex items-center gap-1 text-accent hover:underline">
              <FileText className="size-3.5" /> Import record
            </Link>
            {tx.source.documentId && (
              <a href={`/api/documents/${tx.source.documentId}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                <ExternalLink className="size-3.5" /> Original document
              </a>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}

const CORRECTION_LABEL = { date: 'Date', amount: 'Amount', description: 'Description' } as const;

function correctionValue(field: keyof typeof CORRECTION_LABEL, v: string | number, currency: string): string {
  if (field === 'amount' && typeof v === 'number') return money(v, { currency });
  if (field === 'date' && typeof v === 'string') return formatDate(v);
  return String(v);
}

/** The row as the document has it, cell by cell. Any of them can be an amount, a balance or an account's number, so privacy mode hides them all. */
export function OriginalRow({ raw }: { raw: Record<string, string> }) {
  return (
    <details className="rounded-lg border border-line">
      <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium text-ink-2">Original row, exactly as imported</summary>
      <div className="border-t border-line px-3 py-2">
        <KeyValue items={Object.entries(raw).map(([k, v]) => [k, <span className="sensitive font-mono text-[12px]">{v}</span>])} />
      </div>
    </details>
  );
}

/** What you corrected, oldest first: the document's reading is kept alongside your value. */
export function CorrectionTrail({ tx }: { tx: Transaction }) {
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <History className="size-4 text-ink-3" /> Your corrections
      </h3>
      <ul className="flex flex-col gap-1.5 text-[13px] text-ink-2">
        {(tx.corrections ?? []).map((c, i) => (
          <li key={i}>
            <span className="font-medium text-ink">{CORRECTION_LABEL[c.field]}</span> <PrivateText>{`was ${correctionValue(c.field, c.from, tx.currency)}, now ${correctionValue(c.field, c.to, tx.currency)}`}</PrivateText>
            <span className="text-ink-3 tabular-nums"> · {formatDate(c.at.slice(0, 10))}</span>
            {c.note && <div className="text-ink-3"><PrivateText>{c.note}</PrivateText></div>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Other documents that showed this payment and filled in details it lacked, oldest first, with what
 * each said differently (the record kept its own).
 */
function SeenInTrail({ tx }: { tx: Transaction }) {
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <FilePlus2 className="size-4 text-ink-3" /> Details from other documents
      </h3>
      <ul className="flex flex-col gap-2 text-[13px] text-ink-2">
        {(tx.seenIn ?? []).map((s, i) => (
          <li key={i}>
            <span className="text-ink">Added {fieldsInWords(s.added)}</span>
            <span className="text-ink-3 tabular-nums"> · {formatDate(s.at.slice(0, 10))}</span>
            {s.said && Object.keys(s.said).length > 0 && (
              <div className="sensitive text-ink-3">
                It said{' '}
                {Object.entries(s.said)
                  .map(([field, here]) => {
                    const d = describeDifference({ field, recorded: '', here });
                    return `${d.label.toLowerCase()} “${d.here}”`;
                  })
                  .join(', ')}
                ; the record kept its own.
              </div>
            )}
            <div className="flex flex-wrap gap-3">
              {s.importId && (
                <Link to={`/import/${s.importId}`} className="inline-flex items-center gap-1 text-accent hover:underline">
                  <FileText className="size-3.5" /> Import record
                </Link>
              )}
              {s.documentId && (
                <a href={`/api/documents/${s.documentId}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                  <ExternalLink className="size-3.5" /> Document
                </a>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Fix a value the import misread. The previous value is kept in the transaction's corrections. */
function CorrectSource({ tx, onDone }: { tx: Transaction; onDone: () => void }) {
  const toast = useToast();
  const [date, setDate] = useState(tx.date);
  const [amount, setAmount] = useState(tx.amount.toFixed(2));
  const [description, setDescription] = useState(tx.description);
  const [note, setNote] = useState('');
  const parsed = parseAmount(amount);
  const changes = {
    ...(date !== tx.date ? { date } : {}),
    ...(parsed !== null && parsed !== tx.amount ? { amount: parsed } : {}),
    ...(description.trim() && description.trim() !== tx.description ? { description: description.trim() } : {}),
  };
  const save = useApiMutation(() => api<Transaction>(`/transactions/${tx.id}`, { method: 'PATCH', body: { ...changes, ...(note.trim() ? { correctionNote: note.trim() } : {}) } }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Corrected; the value that was read is kept' });
      onDone();
    },
  });
  return (
    <details className="border-t border-line">
      <summary className="flex cursor-pointer items-center gap-1.5 pt-3 pb-1 text-[13px] font-medium text-ink-2">
        <PencilLine className="size-3.5" /> Correct a misread date, amount or description
      </summary>
      <form
        className="flex flex-col gap-3 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(undefined);
        }}
      >
        <p className="text-[13px] text-ink-3">Only for values the import got wrong. Balances and totals use your value; the transaction keeps a note of what was read.</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Date">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </Field>
          <Field label="Amount" hint="Money out is negative" error={parsed === null ? 'Not an amount' : undefined}>
            <AmountInput signed value={amount} onText={setAmount} />
          </Field>
        </div>
        <Field label="Description">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="Why (optional)">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. the statement has a 1 where the scan read a 7" />
        </Field>
        {save.error && <Callout tone="bad">{save.error.message}</Callout>}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!Object.keys(changes).length || parsed === null}>
            Save correction
          </Button>
        </div>
      </form>
    </details>
  );
}

export function SelectionBar({ count, onClear, children, hint }: { count: number; onClear: () => void; children: ReactNode; hint?: ReactNode }) {
  if (!count) return null;
  return (
    <div className="no-print sticky bottom-4 z-20 mx-auto mt-3 flex w-fit max-w-full flex-col gap-1.5 rounded-xl border border-line bg-panel px-4 py-2.5 shadow-lg">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-[13px] font-medium text-ink">{count} selected</span>
        {children}
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear
        </Button>
      </div>
      {hint && <div className="hidden text-xs text-ink-3 md:block">{hint}</div>}
    </div>
  );
}
