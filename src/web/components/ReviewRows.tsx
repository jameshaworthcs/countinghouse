// An import's rows for one account, to tick, categorise and correct before they are recorded: the new
// ones first, then those that may be recorded already, then (folded) those that are. The same order
// is what a Shift-click's range and the keyboard run over (lib/review-rows.ts).
//
// With a row focused: j and k move, Space ticks. Only then: nothing listens for a letter anywhere
// else, and never while a field has the focus (WCAG 2.1.4).

import { ChevronDown, ChevronRight, Ellipsis, FileSearch, Link2, Pencil, TriangleAlert, Wand2 } from 'lucide-react';
import { DropdownMenu } from 'radix-ui';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { DraftLinkView, DraftOverlapView } from '../../shared/api';
import { describeDetail, describeDifference } from '../../shared/detail';
import { isReinvested } from '../../shared/review';
import type { DraftSection, DraftTransaction, ImportRecord, Rule } from '../../shared/schema';
import { api, useApi, useApiMutation, type SourceHints } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, formatDate, plural } from '../lib/format';
import { applyRule, categoriseTicked, groupRows, recordedLine, rowsOnScreen, suggestedMatch } from '../lib/review-rows';
import { nextSelection, type Anchor } from '../lib/selection';
import { useShiftHold } from '../lib/useSelection';
import { LinkDialog, LinkLine } from './DraftLinks';
import { PrivateText } from './Private';
import { CategorySelect } from './TransactionList';
import { Button, Callout, Checkbox, Dialog, Field, Input, Kbd, Money, NumberInput, tableClasses, useToast, type ClickModifiers } from './ui';

/** What a section's rows need to show and change their transfer links (components/DraftLinks.tsx). */
export interface Linking {
  importId: string;
  views: Record<string, DraftLinkView> | undefined;
  /** Rows also present in another waiting import of the same account or batch. */
  overlaps?: Record<string, DraftOverlapView[]> | undefined;
  /** Waiting for review: links can change. */
  editable: boolean;
  onChanged: (r: ImportRecord) => void;
}

type Row = DraftTransaction & SourceHints;

/** Ticked in as a payment of its own, a row adds nothing to the payment it matched. */
const ticked = (t: DraftTransaction, on: boolean): DraftTransaction => (on === t.include ? t : { ...t, include: on, ...(on && t.adds?.include ? { adds: { ...t.adds, include: false } } : {}) });

/**
 * A row matched to a recorded payment that knows more about it: what it would fill in, ticked to
 * add it on commit, and what it says differently, which stays as recorded (shared/detail.ts). A
 * line or two under the row, so a statement overlapping an export stays easy to read.
 */
function AddsDetail({ t, currency, onChange }: { t: DraftTransaction; currency: string; onChange: (p: Partial<DraftTransaction>) => void }) {
  const { cats } = useAppData();
  const adds = t.adds!;
  const lines = describeDetail(adds.fields, currency);
  const differs = adds.differs.map(describeDifference);
  const on = adds.include && !t.include;
  const name = t.payee ?? t.description;
  return (
    <div className="flex items-start gap-2 text-xs">
      <Checkbox checked={on} disabled={t.include} onChange={(v) => onChange({ adds: { ...adds, include: v }, ...(v ? { include: false } : {}) })} ariaLabel={`Add these details to the recorded payment, ${name}`} />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <span className="font-medium text-ink">{t.status === 'duplicate' ? 'Add to the recorded payment: ' : 'The same payment? Add to it: '}</span>
        <span className="sensitive text-ink-2">
          {lines.map((l, i) => (
            <Fragment key={l.label}>
              {i > 0 && <span className="text-ink-3"> · </span>}
              <span className="text-ink-3">{l.label}</span> {l.value}
            </Fragment>
          ))}
        </span>
        {adds.category && (
          <div className="text-ink-2">
            Its category becomes {adds.category.to ? cats.name(adds.category.to) : 'uncategorised'}
            {adds.category.from ? ` (was ${cats.name(adds.category.from)})` : ''}.
          </div>
        )}
        {differs.length > 0 && (
          <div className="sensitive text-ink-3">
            The record keeps its own {differs.map((d) => `${d.label.toLowerCase()}, “${d.recorded}”`).join('; ')}; this says {differs.map((d) => `“${d.here}”`).join('; ')}.
          </div>
        )}
        {t.include && <div className="text-ink-3">Ticked in as a payment of its own, so nothing is added to the recorded one.</div>}
      </div>
    </div>
  );
}

/** A rule from a row: the words to look for, the category they get, and what it would change already recorded. */
function RuleDialog({ row, onClose, onMade }: { row: DraftTransaction; onClose: () => void; onMade: (rule: { id: string; value: string; category: string }) => void }) {
  const { cats } = useAppData();
  const toast = useToast();
  const [value, setValue] = useState(() => suggestedMatch(row));
  const [category, setCategory] = useState(row.category);
  const words = value.trim();
  const body = { name: `${words} → ${category ? cats.name(category) : ''}`, enabled: true, priority: 100, match: { field: 'description', op: 'contains', value: words, caseSensitive: false }, set: { category } };
  const preview = useApi<{ count: number; moves: { count: number }[] }>(['rule-preview', words, category], words && category ? '/rules/preview' : null, { body });
  const make = useApiMutation(() => api<{ rule: Rule; result: { recategorised: number } | null }>('/rules', { body: { ...body, apply: true } }), {
    onSuccess: (r) => {
      const n = r.result?.recategorised ?? 0;
      toast({ tone: 'good', text: `Rule made${n ? `; ${plural(n, 'recorded payment')} updated` : ''}` });
      onMade({ id: r.rule.id, value: words, category: category! });
      onClose();
    },
    onError: () => undefined,
  });
  const moved = preview.data?.moves.reduce((n, m) => n + m.count, 0) ?? 0;
  const inRow = row.description.toLowerCase().includes(words.toLowerCase());
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title="Make this a rule"
      description="For this import’s rows, those recorded already and every import after. Categories you have set yourself stay."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={make.isPending} disabled={!words || !category || !inRow} onClick={() => make.mutate(undefined)}>
            Make the rule
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (words && category && inRow) make.mutate(undefined);
        }}
      >
        <Field label="When the description holds" hint={<span className="sensitive">{row.description}</span>} error={words && !inRow ? 'This row’s description does not hold that' : undefined}>
          <Input value={value} onChange={(e) => setValue(e.target.value)} maxLength={200} className="sensitive" data-autofocus />
        </Field>
        <Field label="Give it">
          <CategorySelect value={category} onChange={setCategory} allowEmpty={!category} placeholder="Choose a category" direction={row.amount > 0 ? 'in' : 'out'} />
        </Field>
        <p className="text-[13px] text-ink-3" aria-live="polite">
          {!words || !category
            ? 'Choose the words and a category.'
            : preview.error
              ? preview.error.message
              : preview.data
                ? `${preview.data.count ? `${plural(preview.data.count, 'recorded payment')} ${preview.data.count === 1 ? 'matches' : 'match'}` : 'No recorded payment matches'}${moved ? `; ${moved} would change category` : ''}.`
                : 'Looking at what is recorded…'}
        </p>
        {make.error && <Callout tone="bad">{make.error.message}</Callout>}
      </form>
    </Dialog>
  );
}

interface RowProps {
  t: Row;
  currency: string;
  flags: string[] | undefined;
  /** Its category can be a rule's: yours, not a company's. */
  categorised: boolean;
  linking: Linking;
  onChange: (p: Partial<DraftTransaction>) => void;
  onTick: (mods: ClickModifiers) => void;
  onRule: () => void;
  /** Shows where the document has it; without it, the page is not known. */
  onLook: (() => void) | undefined;
  /** Is this the row the keyboard is on? */
  current: boolean;
  onFocus: () => void;
  wide: boolean;
  showYear: boolean;
}

/** What is said under a row's name: its link, what kind of payment it is, and anything to check. */
function RowNotes({ t, flags, linking }: Pick<RowProps, 't' | 'flags' | 'linking'>) {
  const unread = Array.isArray(t.notInText) ? (t.notInText.length ? `Not in the PDF’s own text: ${t.notInText.join(', ')}` : undefined) : t.notInText ? 'Not all of it is in the PDF’s own text' : undefined;
  const warnings = [...(flags ?? []), ...(unread ? [unread] : [])];
  const overlaps = linking.overlaps?.[t.key];
  return (
    <>
      <LinkLine importId={linking.importId} row={t} view={linking.views?.[t.key]} onChanged={linking.onChanged} />
      {overlaps && overlaps.length > 0 && (
        <div className="text-xs text-ink-3">
          Also on{' '}
          {overlaps.map((o, i) => (
            <Fragment key={`${o.importId}:${o.key}`}>
              {i > 0 && ', '}
              <Link to={`/import/${o.importId}`} className="text-accent hover:underline">
                <PrivateText>{o.fileName}</PrivateText>
              </Link>
            </Fragment>
          ))}{' '}
          (deduplicated on commit)
        </div>
      )}
      {t.pending && <div className="text-xs text-ink-3">Pending</div>}
      {isReinvested(t) && (
        <div className="text-xs text-ink-3" title="On accumulation units the income buys more of the fund: the fund’s value holds it already, and the account’s cash never sees it.">
          Reinvested inside the fund
        </div>
      )}
      {t.insideAccount && (
        <div className="text-xs text-ink-3" title="The account’s statements count this Space in its balance and list no move to or from it, so recording it would be money in or out they never saw.">
          Move {t.amount < 0 ? 'to' : 'from'} your Space “{t.insideAccount}”: inside the account
        </div>
      )}
      {warnings.map((f) => (
        <div key={f} className="flex items-start gap-1 text-xs text-warn-ink">
          <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden /> {f}
        </div>
      ))}
    </>
  );
}

function RowMenu({ t, linking, editing, onEdit, onRule, onLook, categorised }: Pick<RowProps, 't' | 'linking' | 'onRule' | 'onLook' | 'categorised'> & { editing: boolean; onEdit: () => void }) {
  const [link, setLink] = useState(false);
  const linked = Boolean(linking.views?.[t.key]);
  const item = 'flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-ink outline-none data-[highlighted]:bg-panel-2';
  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger className="inline-flex size-8 items-center justify-center rounded-lg text-ink-3 hover:bg-panel-2 hover:text-ink" aria-label={`More for ${t.payee ?? t.description}`} title="Edit, link, make a rule">
          <Ellipsis className="size-4" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="end" sideOffset={4} className="z-50 min-w-52 rounded-lg border border-line bg-panel p-1 shadow-lg">
            {onLook && (
              <DropdownMenu.Item className={item} onSelect={onLook}>
                <FileSearch className="size-4 text-ink-3" aria-hidden /> Show it on page {t.sourcePage}
              </DropdownMenu.Item>
            )}
            <DropdownMenu.Item className={item} onSelect={onEdit}>
              <Pencil className="size-4 text-ink-3" aria-hidden /> {editing ? 'Stop editing' : 'Edit what it says'}
            </DropdownMenu.Item>
            {categorised && linking.editable && (
              <DropdownMenu.Item className={item} onSelect={onRule}>
                <Wand2 className="size-4 text-ink-3" aria-hidden /> Make this a rule…
              </DropdownMenu.Item>
            )}
            {linking.editable && t.status !== 'duplicate' && (
              <DropdownMenu.Item className={item} onSelect={() => setLink(true)}>
                <Link2 className="size-4 text-ink-3" aria-hidden /> {linked ? 'Link to something else…' : 'Link the other side of a transfer…'}
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {link && <LinkDialog importId={linking.importId} row={t} onClose={() => setLink(false)} onLinked={linking.onChanged} />}
    </>
  );
}

const ROW_FOCUS = 'scroll-mt-4 scroll-mb-32 focus-visible:-outline-offset-2';

function TxRow({ t, currency, flags, categorised, linking, onChange, onTick, onRule, onLook, current, onFocus, wide, showYear }: RowProps) {
  const [editing, setEditing] = useState(false);
  const name = t.payee ?? t.description;
  /** The document's own words, where the payee is not them already. */
  const said = Boolean(t.payee) && t.payee!.toLowerCase() !== t.description.toLowerCase();
  // A row that fills in a recorded payment is doing something, though it is not recorded again.
  const muted = !t.include && !t.adds?.include;
  const tick = <Checkbox checked={t.include} onChange={(_, mods) => onTick(mods)} ariaLabel={`Record ${name}, ${formatDate(t.date)}`} className="py-1" />;
  const category = <CategorySelect value={t.category} onChange={(v) => onChange({ category: v, categorisedBy: 'user' })} className="h-8 pr-7 text-[13px]" direction={t.amount > 0 ? 'in' : 'out'} ariaLabel={`Category of ${name}`} />;
  const amount = <Money value={t.amount} currency={currency} className={cn('text-[13px] font-medium', muted ? 'text-ink-3' : t.amount > 0 ? 'text-good-ink' : 'text-ink')} />;
  const menu = <RowMenu t={t} linking={linking} categorised={categorised} editing={editing} onEdit={() => setEditing((e) => !e)} onRule={onRule} onLook={onLook} />;
  const day = <Input type="date" value={t.date} onChange={(e) => onChange({ date: e.target.value })} className="h-8" aria-label="Date" />;
  const words = <Input value={t.description} onChange={(e) => onChange({ description: e.target.value })} className="sensitive h-8" aria-label="Description" />;
  const figure = <NumberInput signed value={t.amount} onValue={(v) => onChange({ amount: v ?? 0 })} className="h-8 text-right" aria-label="Amount" />;
  const shared = {
    'data-row': t.key,
    tabIndex: current ? 0 : -1,
    onFocus,
    'aria-label': `${name}, ${formatDate(t.date)}, ${t.include ? 'ticked' : 'not ticked'}`,
    // Shift-clicking ticks a range, so it must not select the table's text.
    onMouseDown: (e: React.MouseEvent) => e.shiftKey && e.preventDefault(),
    // Choosing the row, away from anything on it that does something, finds it on the page.
    onClick: (e: React.MouseEvent) => onLook && !(e.target as HTMLElement).closest('button,a,input,select,label,[role="menu"],[role="dialog"]') && onLook(),
  };
  const tone = cn(flags?.length ? 'bg-warn-soft/60' : '', onLook && 'cursor-pointer');
  if (!wide)
    return (
      <li {...shared} className={cn('flex gap-2.5 px-5 py-2.5', tone, ROW_FOCUS)}>
        {tick}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3">
            <span className={cn('min-w-0 truncate text-sm font-medium', muted ? 'text-ink-3' : 'text-ink')}>{name}</span>
            <span className="flex shrink-0 items-baseline gap-3">
              {t.balanceAfter !== undefined && (
                <span className="hidden text-xs text-ink-3 sm:inline">
                  balance <Money value={t.balanceAfter} currency={currency} />
                </span>
              )}
              {!editing && amount}
            </span>
          </div>
          <div className="mt-1 flex items-center gap-2">
            <span className="shrink-0 text-xs text-ink-3 tabular-nums">
              {formatDate(t.date, { year: showYear })}
              {t.detail?.time && <span className="hidden sm:inline"> {t.detail.time.slice(0, 5)}</span>}
            </span>
            {/* With room beside a document, the words it prints are there to check too; on a phone the category has the line. */}
            <span className="hidden min-w-0 flex-1 truncate text-xs text-ink-3 sm:block">{said && <PrivateText>{t.description}</PrivateText>}</span>
            <div className="min-w-0 flex-1 sm:w-60 sm:flex-none">{category}</div>
            <div className="-mr-2">{menu}</div>
          </div>
          {editing && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <div className="col-span-2">{words}</div>
              {day}
              {figure}
            </div>
          )}
          <RowNotes t={t} flags={flags} linking={linking} />
          {t.adds && (
            <div className="mt-1.5">
              <AddsDetail t={t} currency={currency} onChange={onChange} />
            </div>
          )}
        </div>
      </li>
    );
  const cell = cn(tableClasses.td, 'px-2 align-top', t.adds && 'border-b-0');
  return (
    <>
      <tr {...shared} className={cn(tone, ROW_FOCUS)}>
        <td className={cn(cell, 'pl-5')}>{tick}</td>
        <td className={cn(cell, 'pt-3 whitespace-nowrap tabular-nums', muted ? 'text-ink-3' : 'text-ink-2')}>
          {formatDate(t.date, { year: showYear })}
          {t.detail?.time && <div className="text-xs text-ink-3">{t.detail.time.slice(0, 5)}</div>}
        </td>
        <td className={cn(cell, 'pt-3 [overflow-wrap:anywhere]')}>
          <div className={cn('font-medium', muted ? 'text-ink-3' : 'text-ink')}>{name}</div>
          {said && (
            <div className="text-xs text-ink-3">
              <PrivateText>{t.description}</PrivateText>
            </div>
          )}
          <RowNotes t={t} flags={flags} linking={linking} />
        </td>
        <td className={cell}>{category}</td>
        <td className={cn(cell, tableClasses.num, 'pt-3')}>
          {amount}
          {t.balanceAfter !== undefined && (
            <div className="text-xs text-ink-3">
              <Money value={t.balanceAfter} currency={currency} />
            </div>
          )}
        </td>
        <td className={cn(cell, 'pr-3 pl-0')}>{menu}</td>
      </tr>
      {editing && (
        <tr>
          <td colSpan={6} className={cn(tableClasses.td, 'bg-panel-2 px-5')}>
            <div className="grid grid-cols-[9rem_minmax(0,1fr)_8rem_auto] items-center gap-2">
              {day}
              {words}
              {figure}
              <Button size="sm" onClick={() => setEditing(false)}>
                Done
              </Button>
            </div>
          </td>
        </tr>
      )}
      {t.adds && (
        <tr>
          <td colSpan={6} className={cn(tableClasses.td, 'pt-0 pr-5 pl-[3.25rem]')}>
            <AddsDetail t={t} currency={currency} onChange={onChange} />
          </td>
        </tr>
      )}
    </>
  );
}

/** A line across the rows: what the ones under it are, or the way to unfold them. */
function GroupLine({ wide, children }: { wide: boolean; children: ReactNode }) {
  if (!wide) return <li className="bg-panel-2 px-5 py-1.5">{children}</li>;
  return (
    <tr>
      <td colSpan={6} className="border-b border-line bg-panel-2 px-5 py-1.5">
        {children}
      </td>
    </tr>
  );
}

/** A table from this width of its own room: under it a description breaks mid-word, so each row takes two lines. */
const TABLE_FROM = 760;

/** Whether an element has at least this much room, whatever the window's size: it may be beside a document. Null until measured. */
function useRoom(from: number): [React.RefObject<HTMLDivElement | null>, boolean | null] {
  const ref = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setRoom(el.getBoundingClientRect().width >= from);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    return () => seen.disconnect();
  }, [from]);
  return [ref, room];
}

export function ReviewRows({ section, flags, categorised, linking, onChange, onLook, focusFirst = false }: { /** Arrived by the keyboard: its first row has the focus, ready for j and k. */ focusFirst?: boolean; section: DraftSection; flags: Map<string, string[]>; categorised: boolean; linking: Linking; onChange: (change: (s: DraftSection) => DraftSection) => void; onLook: ((t: Row) => void) | undefined }) {
  const [pane, wide] = useRoom(TABLE_FROM);
  const [open, setOpen] = useState(false);
  const [bulk, setBulk] = useState<string | undefined>();
  const [rule, setRule] = useState<DraftTransaction | null>(null);
  const [at, setAt] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  // Ticking rows in and out with Shift and Ctrl/⌘, as in the transactions list (lib/selection.ts).
  const holdOf = useShiftHold();
  const anchor = useRef<Anchor | undefined>(undefined);

  const groups = groupRows(section.transactions);
  const visible = rowsOnScreen(groups, open);
  const keys = visible.map((t) => t.key);
  const current = at !== undefined && keys.includes(at) ? at : keys[0];
  const showYear = new Set(section.transactions.map((t) => t.date.slice(0, 4))).size > 1;
  const chosen = section.transactions.filter((t) => t.include).length;
  // Rows matched for certain, whose details can be added all at once; a possible match is yours to judge.
  const certain = groups.recorded.filter((t) => t.adds && !t.include);
  const setRows = (change: (t: DraftTransaction) => DraftTransaction) => onChange((s) => ({ ...s, transactions: s.transactions.map(change) }));

  const tick = (key: string, mods: ClickModifiers) => {
    const included = new Set(section.transactions.filter((t) => t.include).map((t) => t.key));
    const next = nextSelection({ selected: included, anchor: anchor.current }, keys, key, mods, holdOf(mods));
    anchor.current = next.anchor;
    setRows((t) => ticked(t, next.selected.has(t.key)));
  };

  const focusRow = (key: string) => list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)?.focus();
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const el = e.target as HTMLElement;
    // Keys that reach here from a menu or dialog opened on a row belong to it.
    if (!list.current?.contains(el)) return;
    const box = el instanceof HTMLInputElement && el.type === 'checkbox';
    if (!box && el.matches('input,select,textarea,[contenteditable="true"]')) return;
    const row = el.closest<HTMLElement>('[data-row]')?.dataset.row;
    if (!row) return;
    if (e.key === 'j' || e.key === 'k') {
      const next = keys[keys.indexOf(row) + (e.key === 'j' ? 1 : -1)];
      e.preventDefault();
      if (next) focusRow(next);
      // A box has its own Space; so has a button.
    } else if (e.key === ' ' && el.dataset.row === row) {
      e.preventDefault();
      if (!e.repeat) tick(row, { shiftKey: e.shiftKey, ctrlKey: false, metaKey: false });
    }
  };

  // Folding changes the rows a range would run over: the next Shift-click starts afresh.
  useEffect(() => {
    anchor.current = undefined;
  }, [open]);

  const first = useRef(focusFirst);
  useEffect(() => {
    // Not before the rows are laid out: a row drawn again as a table's loses the focus.
    if (!first.current || wide === null) return;
    first.current = false;
    list.current?.querySelector<HTMLElement>('[data-row]')?.focus({ preventScroll: true });
  }, [wide]);

  const row = (t: Row) => (
    <TxRow
      key={t.key}
      t={t}
      currency={section.currency}
      flags={flags.get(t.key)}
      categorised={categorised}
      linking={linking}
      onChange={(p) => setRows((x) => (x.key === t.key ? { ...x, ...p } : x))}
      onTick={(mods) => tick(t.key, mods)}
      onRule={() => setRule(t)}
      onLook={onLook && t.sourcePage !== undefined ? () => onLook(t) : undefined}
      current={t.key === current}
      onFocus={() => setAt(t.key)}
      wide={Boolean(wide)}
      showYear={showYear}
    />
  );
  const body = (
    <>
      {groups.fresh.map(row)}
      {groups.possible.length > 0 && (
        <GroupLine wide={Boolean(wide)}>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-warn-ink">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
            {plural(groups.possible.length, 'possible duplicate')}: tick one only if it is a payment of its own
          </span>
        </GroupLine>
      )}
      {groups.possible.map(row)}
      {groups.recorded.length > 0 && (
        <GroupLine wide={Boolean(wide)}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1 py-0.5 text-[13px] font-medium text-ink-2 hover:text-ink">
              {open ? <ChevronDown className="size-4 text-ink-3" aria-hidden /> : <ChevronRight className="size-4 text-ink-3" aria-hidden />}
              {recordedLine(groups.recorded)}
            </button>
            {certain.length > 0 && (
              <Checkbox
                checked={certain.every((t) => t.adds!.include)}
                indeterminate={certain.some((t) => t.adds!.include) && !certain.every((t) => t.adds!.include)}
                onChange={(v) => {
                  const mine = new Set(certain.map((t) => t.key));
                  setRows((t) => (mine.has(t.key) && t.adds ? { ...t, adds: { ...t.adds, include: v } } : t));
                }}
                label={<span className="text-[13px]">Add what they show to the recorded payments</span>}
              />
            )}
          </div>
        </GroupLine>
      )}
      {open && groups.recorded.map(row)}
    </>
  );
  const every = (label?: ReactNode) => (
    <Checkbox
      checked={visible.every((t) => t.include)}
      indeterminate={visible.some((t) => t.include) && !visible.every((t) => t.include)}
      onChange={(v) => {
        anchor.current = undefined;
        const shown = new Set(keys);
        setRows((t) => (shown.has(t.key) ? ticked(t, v) : t));
      }}
      {...(label ? { label } : { ariaLabel: 'Record every row shown' })}
    />
  );
  return (
    <div ref={pane}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="text-[13px] text-ink-2">
          <span className="font-semibold text-ink">{groups.fresh.length ? plural(groups.fresh.length, 'new transaction') : 'No new transactions'}</span>
          {section.periodStart && section.periodEnd && (
            <span className="text-ink-3">
              {' '}
              · {formatDate(section.periodStart)} – {formatDate(section.periodEnd)}
            </span>
          )}
          {visible.length > 1 && (
            <span className="ml-2 hidden text-xs text-ink-3 pointer-fine:inline">
              <Kbd>j</Kbd> <Kbd>k</Kbd> move, <Kbd>Space</Kbd> ticks
            </span>
          )}
        </div>
        {categorised && chosen > 1 && (
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="min-w-0 flex-1 sm:w-48 sm:flex-none">
              <CategorySelect value={bulk} onChange={setBulk} placeholder="Choose a category" className="h-8 text-[13px]" ariaLabel="Category for the ticked rows" />
            </div>
            <Button
              size="sm"
              disabled={!bulk}
              onClick={() => {
                onChange((s) => categoriseTicked(s, bulk));
                setBulk(undefined);
              }}
            >
              Set on {chosen} ticked
            </Button>
          </div>
        )}
      </div>
      <div ref={list} onKeyDown={onKeyDown} role="group" aria-label="Rows to record" className="-mx-5 border-t border-line">
        {wide ? (
          <table className={cn(tableClasses.table, 'table-fixed')}>
            <colgroup>
              <col className="w-11" />
              <col className={showYear ? 'w-[6.5rem]' : 'w-[4.75rem]'} />
              <col />
              <col className="w-56" />
              <col className="w-28" />
              <col className="w-11" />
            </colgroup>
            {visible.length > 0 && (
              <thead>
                <tr>
                  <th className={cn(tableClasses.th, 'px-2 pl-5')}>
                    {every()}
                  </th>
                  <th className={cn(tableClasses.th, 'px-2')}>Date</th>
                  <th className={cn(tableClasses.th, 'px-2')}>Description</th>
                  <th className={cn(tableClasses.th, 'px-2')}>Category</th>
                  <th className={cn(tableClasses.th, 'px-2 text-right')}>Amount</th>
                  <th className={cn(tableClasses.th, 'px-0')}>
                    <span className="sr-only">More</span>
                  </th>
                </tr>
              </thead>
            )}
            <tbody>{body}</tbody>
          </table>
        ) : wide === null ? null : (
          <ul className="divide-y divide-line border-b border-line">
            {visible.length > 1 && <li className="px-5 py-1.5 text-[13px] text-ink-2">{every('Record every row shown')}</li>}
            {body}
          </ul>
        )}
      </div>
      {rule && <RuleDialog row={rule} onClose={() => setRule(null)} onMade={(r) => onChange((s) => applyRule(s, r))} />}
    </div>
  );
}
