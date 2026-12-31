import { Eye, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { EnrichPreview } from '../../../shared/api';
import type { Rule } from '../../../shared/schema';
import { CategorySelect } from '../../components/TransactionList';
import { Button, Callout, Card, Checkbox, Field, Input, Money, Select, SortHeader, tableClasses, useToast } from '../../components/ui';
import { api, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn } from '../../lib/format';
import { Sorted } from '../../lib/sort';
import { ReapplyPreview, type ReapplyBody } from './ReapplyPreview';

export function RulesEditor() {
  const { data, cats, accountName } = useAppData();
  const toast = useToast();
  const [value, setValue] = useState('');
  const [op, setOp] = useState<Rule['match']['op']>('contains');
  // Money in only, money out only, or either way.
  const [direction, setDirection] = useState<'in' | 'out' | ''>('');
  const [category, setCategory] = useState<string | undefined>();
  const [payee, setPayee] = useState('');
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const match = { field: 'description' as const, op, value, caseSensitive: false, ...(direction ? { direction } : {}) };
  useEffect(() => {
    if (!value.trim()) return setPreviewCount(null);
    const t = setTimeout(() => {
      void api<{ count: number }>('/rules/preview', { body: { enabled: true, priority: 100, match: { field: 'description', op, value, caseSensitive: false, ...(direction ? { direction } : {}) }, set: {} } })
        .then((r) => setPreviewCount(r.count))
        .catch(() => setPreviewCount(null));
    }, 300);
    return () => clearTimeout(t);
  }, [value, op, direction]);
  const add = useApiMutation(
    () => api<{ result: { recategorised: number } | null }>('/rules', { body: { name: `${value} → ${cats.name(category)}`, enabled: true, priority: 100, match, set: { ...(category ? { category } : {}), ...(payee ? { payee } : {}) }, apply: true } }),
    {
      onSuccess: (r) => {
        toast({ tone: 'good', text: `Rule added; ${r.result?.recategorised ?? 0} transactions updated` });
        setValue('');
        setPayee('');
        setDirection('');
      },
    },
  );
  const toggle = useApiMutation((r: Rule) => api(`/rules/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled } }));
  const del = useApiMutation((id: string) => api(`/rules/${id}`, { method: 'DELETE' }));
  const [preview, setPreview] = useState<EnrichPreview | null>(null);
  const check = useApiMutation(() => api<EnrichPreview>('/enrich/preview', { method: 'POST' }), { onSuccess: setPreview });
  const rerun = useApiMutation((body: ReapplyBody) => api<{ recategorised: number; transfersLinked: number; tagged?: number; decided: number; rules: number }>('/enrich', { body: body as unknown as Record<string, unknown> }), {
    onSuccess: (r) => {
      toast({ tone: 'good', text: [`${r.recategorised} recategorised`, r.decided && `${r.decided} with your category`, r.rules && `${r.rules} rule${r.rules === 1 ? '' : 's'} made`, r.transfersLinked && `${r.transfersLinked} transfers linked`, r.tagged && `${r.tagged} payment${r.tagged === 1 ? '' : 's'} tagged`].filter(Boolean).join(', ') });
      setPreview(null);
    },
  });
  return (
    <div className="flex flex-col gap-5">
      <Card title="Add a rule" description="Rules run before the built-in UK merchant list. Your manual edits are never overwritten.">
        <div className="grid gap-3 sm:grid-cols-[140px_1fr_130px_1fr_1fr_auto] sm:items-end">
          <Field label="When description">
            <Select value={op} onChange={(e) => setOp(e.target.value as Rule['match']['op'])}>
              <option value="contains">contains</option>
              <option value="startsWith">starts with</option>
              <option value="equals">equals</option>
              <option value="regex">matches regex</option>
            </Select>
          </Field>
          <Field label="Text" hint={previewCount !== null ? `${previewCount} existing transactions match` : ' '}>
            <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder="e.g. PAYPAL *STEAM" />
          </Field>
          <Field label="For">
            <Select value={direction} onChange={(e) => setDirection(e.target.value as 'in' | 'out' | '')}>
              <option value="">In or out</option>
              <option value="in">Money in</option>
              <option value="out">Money out</option>
            </Select>
          </Field>
          <Field label="Set category">
            <CategorySelect value={category} onChange={setCategory} placeholder="(leave)" direction={direction || undefined} />
          </Field>
          <Field label="Set payee">
            <Input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="(leave)" />
          </Field>
          <Button variant="primary" icon={<Plus className="size-4" />} loading={add.isPending} disabled={!value.trim() || (!category && !payee)} onClick={() => add.mutate(undefined)}>
            Add
          </Button>
        </div>
        {add.error && <Callout tone="bad" className="mt-3">{add.error.message}</Callout>}
      </Card>
      <Card
        title={`Your rules (${data.rules.length})`}
        description="Preview changes to past transactions before applying them."
        padded={false}
        actions={
          <Button size="sm" icon={<Eye className="size-3.5" />} loading={check.isPending} onClick={() => check.mutate(undefined)}>
            Preview re-applying to history
          </Button>
        }
      >
        {check.error && <Callout tone="bad" className="mx-5 my-3">{check.error.message}</Callout>}
        {preview && <ReapplyPreview key={JSON.stringify([preview.recategorised, preview.groups.length, preview.tagged.length])} preview={preview} applying={rerun.isPending} error={rerun.error?.message} onApply={(body) => rerun.mutate(body)} onCancel={() => setPreview(null)} />}
        {data.rules.length ? (
          <Sorted rows={[...data.rules].sort((a, b) => a.priority - b.priority)} columns={{ when: { value: (r) => r.match.value }, then: { value: (r) => (r.set.category ? cats.path(r.set.category) : r.set.payee) }, on: { value: (r) => (r.enabled ? 0 : 1), first: 'asc' } }}>
            {({ rows, sortProps }) => (
              <table className={tableClasses.table}>
                <thead>
                  <tr>
                    <SortHeader label="When" sort={sortProps('when')} />
                    <SortHeader label="Then" sort={sortProps('then')} />
                    <SortHeader label="On" sort={sortProps('on')} />
                    <th className={cn(tableClasses.th, 'relative')}><span className="sr-only">Delete</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className={r.enabled ? '' : 'opacity-50'}>
                      <td className={tableClasses.td}>
                        {r.match.field} {r.match.op} <code className="rounded bg-panel-2 px-1">{r.match.value}</code>
                        {r.match.direction && <span className="text-ink-3">, money {r.match.direction}</span>}
                        {r.match.amountMin !== undefined && r.match.amountMax !== undefined && <span className="text-ink-3">, <Money value={r.match.amountMin} decimals={0} /> to <Money value={r.match.amountMax} decimals={0} /></span>}
                        {r.match.accountIds?.length ? <div className="text-[12px] text-ink-3">only {r.match.accountIds.map(accountName).join(', ')}</div> : null}
                      </td>
                      <td className={tableClasses.td}>{[r.set.category ? cats.path(r.set.category) : null, r.set.payee ? `payee “${r.set.payee}”` : null, r.set.tags?.length ? `tags ${r.set.tags.join(', ')}` : null].filter(Boolean).join(' · ')}</td>
                      <td className={tableClasses.td}>
                        <Checkbox checked={r.enabled} onChange={() => toggle.mutate(r)} ariaLabel={`Use the rule for ${r.match.field} ${r.match.op} ${r.match.value}`} />
                      </td>
                      <td className={cn(tableClasses.td, 'text-right')}>
                        <button className="text-ink-3 hover:text-bad-ink" aria-label="Delete rule" onClick={() => del.mutate(r.id)}>
                          <Trash2 className="size-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Sorted>
        ) : (
          <div className="border-t border-line px-5 py-6 text-[13px] text-ink-3">No rules yet. You can also create one when you recategorise a transaction.</div>
        )}
      </Card>
      <CsvProfilesCard />
    </div>
  );
}

function CsvProfilesCard() {
  const { data } = useAppData();
  const del = useApiMutation((id: string) => api(`/csv-profiles/${id}`, { method: 'DELETE' }));
  if (!data.csvProfiles.length) return null;
  return (
    <Card title="Saved CSV layouts" padded={false}>
      <ul className="divide-y divide-line border-t border-line">
        {data.csvProfiles.map((p) => (
          <li key={p.id} className="flex items-center gap-3 px-5 py-2.5 text-[13px]">
            <span className="flex-1 font-medium text-ink">{p.name}</span>
            <span className="truncate text-ink-3">{p.headerSignature.slice(0, 5).join(', ')}</span>
            <button className="text-ink-3 hover:text-bad-ink" aria-label={`Delete ${p.name}`} onClick={() => del.mutate(p.id)}>
              <Trash2 className="size-4" />
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
