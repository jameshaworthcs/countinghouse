// The columns of a CSV (or a spreadsheet's first table) as the reader takes them, to choose or change,
// with its first rows read by them as you do.

import { Pencil, TriangleAlert } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import type { ImportView } from '../../shared/api';
import { isModelEngine } from '../../shared/providers';
import type { CsvProfile, ImportRecord } from '../../shared/schema';
import { api, useApiMutation } from '../lib/api';
import { missingColumns, previewDateOrder, previewRows } from '../lib/csv-preview';
import { cn, formatDate, plural } from '../lib/format';
import { Button, Callout, Card, Field, Input, Money, Select, TableScroll, tableClasses, useToast } from './ui';

/**
 * A spreadsheet is read one of two ways: its first table mapped like a CSV, or, when it is not a list
 * of payments (a timesheet, a sheet a month), every sheet read by Claude like a document.
 */
export function SheetReadAs({ rec }: { rec: ImportView }) {
  const byClaude = isModelEngine(rec.extraction.engine);
  const redo = useApiMutation(() => api(`/imports/${rec.id}/reprocess`, { body: { readAs: byClaude ? 'columns' : 'document' } }));
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-panel px-5 py-3 text-[13px] text-ink-2">
      <span className="min-w-0 flex-1">{byClaude ? 'Every sheet was read by the agent, as this spreadsheet is not a list of payments.' : 'Its first table is read as a list of payments, column by column.'}</span>
      <Button size="sm" variant="secondary" loading={redo.isPending} onClick={() => redo.mutate(undefined)}>
        {byClaude ? 'Map its columns instead' : 'Read it with the agent instead'}
      </Button>
      {redo.error && <span className="w-full text-bad-ink">{redo.error.message}</span>}
    </div>
  );
}

const ROLE_LABELS: [Exclude<keyof CsvProfile['columns'], 'description'>, string][] = [
  ['date', 'Date'],
  ['amount', 'Amount (signed)'],
  ['debit', 'Money out'],
  ['credit', 'Money in'],
  ['balance', 'Balance'],
  ['currency', 'Currency'],
  ['category', 'Bank category'],
  ['type', 'Type'],
  ['reference', 'Reference'],
  ['time', 'Time'],
];

/** The first rows as the columns chosen would have them read, changing with each choice. */
function Preview({ mapping, profile }: { mapping: NonNullable<ImportRecord['mapping']>; profile: CsvProfile }) {
  const rows = useMemo(() => previewRows(mapping.headers, mapping.sample, profile), [mapping, profile]);
  const dates = useMemo(() => previewDateOrder(mapping.headers, mapping.sample, profile), [mapping, profile]);
  if (!rows.length) return null;
  const unread = rows.filter((r) => r.problem).length;
  const balances = rows.some((r) => r.balance !== null);
  return (
    <div className="-mx-5 border-y border-line">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 px-5 pt-3 pb-1 text-[13px]" aria-live="polite">
        <h3 className="font-semibold text-ink">How its first rows will be read</h3>
        {unread > 0 && (
          <span className="inline-flex items-center gap-1 text-warn-ink">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> {unread} of {plural(rows.length, 'row')} can’t be read this way
          </span>
        )}
        {dates.unsure && <p className="w-full text-ink-3">These dates could be day or month first. They are shown day first, unless a later row in the file settles it: choose the date format if you know it.</p>}
      </div>
      <TableScroll label="The first rows as they will be read">
        <table className={tableClasses.table}>
          <thead>
            <tr>
              <th className={cn(tableClasses.th, 'pl-5')}>Date</th>
              <th className={tableClasses.th}>Description</th>
              <th className={cn(tableClasses.th, 'text-right', !balances && 'pr-5')}>Amount</th>
              {balances && <th className={cn(tableClasses.th, 'hidden pr-5 text-right sm:table-cell')}>Balance</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.problem ? 'bg-warn-soft/60' : undefined}>
                <td className={cn(tableClasses.td, 'pl-5 whitespace-nowrap tabular-nums')}>{r.date ? formatDate(r.date) : <span className="text-warn-ink">{r.problem}</span>}</td>
                <td className={cn(tableClasses.td, 'sensitive [overflow-wrap:anywhere]')}>{r.description || <span className="text-ink-3">(no description)</span>}</td>
                <td className={cn(tableClasses.td, tableClasses.num, !balances && 'pr-5')}>{r.amount !== null ? <Money value={r.amount} currency={r.currency} className={r.amount > 0 ? 'text-good-ink' : undefined} /> : <span className="text-warn-ink">{r.date ? r.problem : '—'}</span>}</td>
                {balances && (
                  <td className={cn(tableClasses.td, tableClasses.num, 'hidden pr-5 text-ink-3 sm:table-cell')}>
                    <Money value={r.balance} currency={r.currency} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}

/**
 * A select for each column of the description, and one to add another. Each is known by its place, not
 * by what is chosen in it, so choosing keeps the keyboard where it is.
 */
export function descriptionSelects(parts: readonly string[], options: (taken: readonly string[]) => ReactNode, onChange: (i: number, value: string) => void): React.ReactElement[] {
  return [...parts, ''].map((p, i) => (
    <Select key={i} value={p} onChange={(e) => onChange(i, e.target.value)} aria-label={i ? `Description, column ${i + 1}` : 'Description'}>
      <option value="">{i < parts.length ? 'Take this one out' : parts.length ? 'And another column…' : 'Choose a column'}</option>
      {options(parts.filter((x) => x !== p))}
    </Select>
  ));
}

/**
 * The columns of a CSV layout no profile knows: asked for before anything is drafted, or, once a
 * draft was made from columns worked out automatically (or chosen), there to change on asking.
 */
export function CsvMapping({ rec, onApplied }: { rec: ImportView; onApplied?: (r: ImportRecord) => void }) {
  const toast = useToast();
  const mapping = rec.mapping!;
  const drafted = rec.status === 'review';
  const [open, setOpen] = useState(!drafted);
  const [profile, setProfile] = useState<CsvProfile>(mapping.profile);
  const [saveAs, setSaveAs] = useState('');
  const apply = useApiMutation(() => api<ImportRecord>(`/imports/${rec.id}/mapping`, { body: { importId: rec.id, revision: rec.revision ?? 0, profile, ...(saveAs.trim() ? { saveAs: saveAs.trim() } : {}) } }), {
    onError: () => undefined,
    onSuccess: (r) => {
      toast({ tone: 'good', text: 'Columns applied' });
      setOpen(false);
      onApplied?.(r);
    },
  });
  const setCol = (role: (typeof ROLE_LABELS)[number][0], value: string) => {
    const columns = { ...profile.columns } as Record<string, unknown>;
    if (value) columns[role] = value;
    else delete columns[role];
    setProfile({ ...profile, columns: columns as CsvProfile['columns'] });
  };
  const parts = profile.columns.description;
  /** The description is one column or several joined in order: choosing nothing in one takes it out. */
  const setPart = (i: number, value: string) => {
    const description = i < parts.length ? parts.flatMap((p, j) => (j !== i ? [p] : value ? [value] : [])) : value ? [...parts, value] : parts;
    setProfile({ ...profile, columns: { ...profile.columns, description } });
  };
  const missing = missingColumns(profile.columns);
  const [title, description] = !drafted
    ? ['Say what its columns are', 'This CSV layout isn’t recognised. Map it once and save it; next time it imports automatically.']
    : /auto-detected/.test(rec.extraction.detail ?? '')
      ? ['Columns worked out from the file', 'This CSV layout isn’t recognised, so its columns were worked out automatically. If the signs or dates are wrong, change them here; save them and the next file like it imports this way.']
      : ['The columns you chose', 'Change them here if the rows still look wrong; save them and the next file like it imports this way.'];
  const options = (taken: readonly string[] = []) =>
    mapping.headers.map((h, i) => (
      <option key={i} value={h} disabled={taken.includes(h)}>
        {h || `(column ${i + 1})`}
      </option>
    ));
  return (
    <Card
      title={title}
      description={description}
      padded={open}
      actions={
        !open && (
          <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setOpen(true)}>
            Change
          </Button>
        )
      }
    >
      {open && (
        <div className="flex flex-col gap-4">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {ROLE_LABELS.slice(0, 1).map(([role, label]) => (
              <Field key={role} label={label}>
                <Select value={profile.columns[role] ?? ''} onChange={(e) => setCol(role, e.target.value)}>
                  <option value="">Not in the file</option>
                  {options()}
                </Select>
              </Field>
            ))}
            <div role="group" aria-label="Description" className="flex flex-col gap-1">
              <span className="text-[13px] font-medium text-ink-2">Description</span>
              {descriptionSelects(parts, options, setPart)}
              {parts.length > 1 && <span className="text-xs text-ink-3">Joined in this order; what one repeats of another is said once.</span>}
            </div>
            {ROLE_LABELS.slice(1).map(([role, label]) => (
              <Field key={role} label={label}>
                <Select value={profile.columns[role] ?? ''} onChange={(e) => setCol(role, e.target.value)}>
                  <option value="">Not in the file</option>
                  {options()}
                </Select>
              </Field>
            ))}
            <Field label="Date format">
              <Select value={profile.dateOrder} onChange={(e) => setProfile({ ...profile, dateOrder: e.target.value as CsvProfile['dateOrder'] })}>
                <option value="DMY">Day/month/year (UK)</option>
                <option value="MDY">Month/day/year (US)</option>
                <option value="YMD">Year-month-day</option>
                <option value="auto">Work it out</option>
              </Select>
            </Field>
            <Field label="Amount signs">
              <Select value={profile.amountSign} onChange={(e) => setProfile({ ...profile, amountSign: e.target.value as CsvProfile['amountSign'] })}>
                <option value="normal">Money out is negative</option>
                <option value="inverted">Money out is positive (card style)</option>
              </Select>
            </Field>
          </div>
          <Preview mapping={mapping} profile={profile} />
          <details className="text-[13px]">
            <summary className="cursor-pointer font-medium text-ink-2">The file’s own columns</summary>
            <TableScroll label="The file’s own columns" className="mt-2">
              <table className={tableClasses.table}>
                <thead>
                  <tr>
                    {mapping.headers.map((h, i) => (
                      <th key={i} className={tableClasses.th}>
                        {h || `(column ${i + 1})`}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {mapping.sample.slice(0, 5).map((r, i) => (
                    <tr key={i}>
                      {r.map((c, j) => (
                        <td key={j} className={cn(tableClasses.td, 'sensitive whitespace-nowrap')}>
                          {c}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </details>
          {apply.error && <Callout tone="bad">{apply.error.message}</Callout>}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <Field label="Save as (optional)" hint="The bank’s name, say: the next file like it is then read this way by itself" className="min-w-0 flex-[1_1_16rem]">
              <Input value={saveAs} onChange={(e) => setSaveAs(e.target.value)} />
            </Field>
            <div className="flex items-center gap-3">
              {missing.length > 0 && <span className="text-[13px] text-ink-3">Still to choose: {missing.join(' and ')}</span>}
              <Button variant="primary" loading={apply.isPending} disabled={missing.length > 0} onClick={() => apply.mutate(undefined)}>
                Use these columns
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
