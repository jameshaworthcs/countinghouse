import { Plus } from 'lucide-react';
import { useState } from 'react';
import type { Category } from '../../../shared/schema';
import { Button, Card, Field, Input, Segmented, Select, useToast } from '../../components/ui';
import { api, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn } from '../../lib/format';

/** Where money of each kind goes, as the add-a-group form says it. */
const KIND_WORDS: Record<Category['kind'], string> = { expense: 'Spending', income: 'Money in', transfer: 'Transfers', investment: 'Investing' };

export function CategoriesEditor() {
  const { data, cats } = useAppData();
  const toast = useToast();
  const [list, setList] = useState<Category[]>(data.categories);
  // Payments go in categories; a group only holds them. Adding one or the other is a choice made
  // first, so a new name never becomes a group by default.
  const [adding, setAdding] = useState<'category' | 'group'>('category');
  const [newName, setNewName] = useState('');
  const [newParent, setNewParent] = useState('');
  const [newKind, setNewKind] = useState<Category['kind']>('expense');
  const save = useApiMutation((l: Category[]) => api('/categories', { method: 'PUT', body: l }), { onSuccess: () => toast({ tone: 'good', text: 'Categories saved' }), onError: (e) => toast({ tone: 'bad', text: e.message }) });
  const groups = list.filter((c) => !c.parent);
  const id = newName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const taken = Boolean(id) && list.some((c) => c.id === id);
  const parent = adding === 'category' ? list.find((c) => c.id === newParent) : undefined;
  const ready = Boolean(id) && !taken && (adding === 'group' || Boolean(parent));
  const add = () => {
    if (!ready) return;
    const next = [...list, adding === 'group' ? { id, name: newName.trim(), kind: newKind } : { id, name: newName.trim(), kind: parent!.kind, parent: parent!.id }];
    setList(next);
    setNewName('');
    save.mutate(next);
  };
  const rename = (c: Category, name: string) => {
    if (!name.trim() || name.trim() === c.name) return;
    const next = list.map((x) => (x.id === c.id ? { ...x, name: name.trim() } : x));
    setList(next);
    save.mutate(next);
  };
  return (
    <Card title="Categories" description="System categories are used in calculations and can’t be removed." padded={false}>
      <div className="flex flex-col gap-2 border-t border-line px-5 py-3">
        <Segmented
          label="Add"
          value={adding}
          onChange={setAdding}
          options={[
            { value: 'category', label: 'Add a category' },
            { value: 'group', label: 'Add a group' },
          ]}
          className="self-start"
        />
        <div className="flex flex-wrap items-end gap-2">
          <Field label={adding === 'category' ? 'Category name' : 'Group name'}>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={adding === 'category' ? 'e.g. Climbing' : 'e.g. Business'} className="w-52" />
          </Field>
          {adding === 'category' ? (
            <Field label="In the group">
              <Select value={newParent} onChange={(e) => setNewParent(e.target.value)} className="w-52">
                <option value="">Choose a group…</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </Select>
            </Field>
          ) : (
            <Field label="For">
              <Select value={newKind} onChange={(e) => setNewKind(e.target.value as Category['kind'])} className="w-40">
                {(Object.keys(KIND_WORDS) as Category['kind'][]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_WORDS[k]}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Button icon={<Plus className="size-4" />} onClick={add} disabled={!ready}>
            {adding === 'group' ? 'Add the group' : parent ? `Add to ${parent.name}` : 'Add the category'}
          </Button>
        </div>
        {taken && <div className="text-[12px] text-bad-ink">“{cats.name(id)}” is in your categories already.</div>}
      </div>
      <div className="grid gap-x-8 border-t border-line px-5 py-4 md:grid-cols-2 xl:grid-cols-3">
        {groups.map((g) => (
          <div key={g.id} className="mb-4 break-inside-avoid">
            <div className="mb-1 flex items-center gap-2 text-[13px] font-semibold text-ink">
              <input
                className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 font-semibold text-ink -outline-offset-1 hover:border-line focus:border-accent"
                defaultValue={g.name}
                onBlur={(e) => rename(g, e.target.value)}
                aria-label={`Rename the group ${g.name}`}
              />
              <span className="text-xs font-normal text-ink-3">{KIND_WORDS[g.kind]}</span>
            </div>
            {!list.some((c) => c.parent === g.id) && <p className="px-1 text-xs text-ink-3">Payments go directly into this group until you add categories.</p>}
            <ul className="flex flex-col gap-0.5">
              {list
                .filter((c) => c.parent === g.id)
                .map((c) => (
                  <li key={c.id} className="flex items-center gap-2 text-[13px]">
                    <input
                      className={cn('min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 -outline-offset-1 hover:border-line focus:border-accent', c.hidden ? 'text-ink-3 line-through' : 'text-ink-2')}
                      defaultValue={c.name}
                      onBlur={(e) => rename(c, e.target.value)}
                      aria-label={`Rename ${c.name}`}
                    />
                    {c.system ? (
                      <span className="text-xs text-ink-3">system</span>
                    ) : (
                      <button
                        className="text-[12px] text-ink-3 hover:text-ink"
                        onClick={() => {
                          const next = list.map((x) => (x.id === c.id ? { ...x, hidden: !x.hidden } : x));
                          setList(next);
                          save.mutate(next);
                        }}
                      >
                        {c.hidden ? 'show' : 'hide'}
                      </button>
                    )}
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="sr-only">{cats.list.length}</div>
    </Card>
  );
}
