// ⌘K: go to any page, account, import or proposal by typing some of its name, or switch privacy mode
// or the theme. It is loaded the first time it is opened (components/Layout.tsx). What it lists, and
// why no amount or account number is ever in it, is in lib/palette.ts.

import { Search, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router';
import type { CompanyBooksListItem, ImportListResponse } from '../../shared/api';
import { useApi } from '../lib/api';
import { useAppData, usePublicDemo } from '../lib/data';
import { cn, plural } from '../lib/format';
import { moveTo, paletteItems, paletteSections, type PaletteItem } from '../lib/palette';
import { usePrefs } from '../lib/prefs';
import { safeName } from '../lib/privacy';
import { useProposals } from '../lib/proposals';
import { IconButton, Kbd, useFocusBack } from './ui';

/** After running an item on Enter, swallow held-Enter repeats until release so focus returning to a Commit button never activates it. */
function swallowHeldEnter() {
  const stop = (ev: globalThis.KeyboardEvent) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    ev.stopPropagation();
  };
  const cleanup = () => {
    window.removeEventListener('keydown', stop, true);
    window.removeEventListener('keyup', onUp, true);
    window.removeEventListener('blur', cleanup);
    clearTimeout(timer);
  };
  const onUp = (ev: globalThis.KeyboardEvent) => {
    if (ev.key === 'Enter') cleanup();
  };
  window.addEventListener('keydown', stop, true);
  window.addEventListener('keyup', onUp, true);
  window.addEventListener('blur', cleanup);
  const timer = window.setTimeout(cleanup, 1000);
}

/** The box and its list. The field keeps the focus throughout: the keys move a mark down the list. */
export function PaletteBox({ items, query, onQuery, onRun, onClose }: { items: PaletteItem[]; query: string; onQuery: (q: string) => void; onRun: (item: PaletteItem) => void; onClose: () => void }) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const sections = useMemo(() => paletteSections(items, query), [items, query]);
  const rows = sections.flatMap((s) => s.items);
  // The list can shorten under the mark (an import committed elsewhere): it stays on a row there is.
  const active = Math.min(at, rows.length - 1);
  const marked = rows[active]?.id;
  const optionId = (item: PaletteItem) => `${id}-${item.id}`;
  // An id is one word: these are said together in aria-labelledby.
  const headingId = (group: string) => `${id}-${group.replaceAll(' ', '-')}`;

  useEffect(() => {
    // To the very top for the first, so its heading shows too.
    if (active === 0) list.current?.scrollTo({ top: 0 });
    else list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, marked]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.repeat) return;
      const item = rows[active];
      if (item) {
        swallowHeldEnter();
        onRun(item);
      }
      return;
    }
    const to = moveTo(e.key, active, rows.length);
    if (to === null) return;
    e.preventDefault();
    setAt(to);
  };

  let n = -1;
  return (
    <>
      <div className="flex items-center gap-2.5 border-b border-line pr-2 pl-4">
        <Search className="size-4 shrink-0 text-ink-3" aria-hidden />
        <input
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls={`${id}-list`}
          aria-activedescendant={rows[active] ? optionId(rows[active]) : undefined}
          aria-autocomplete="list"
          aria-label="Search pages, accounts and actions"
          placeholder="Search pages, accounts and actions"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="go"
          data-autofocus
          value={query}
          onChange={(e) => {
            onQuery(e.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
          // An amount you type to search for is yours: privacy mode blurs it here as anywhere. On a phone, 16px keeps the page from zooming in on it.
          className={cn('h-12 min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-ink-3 focus:outline-none sm:text-sm', safeName(query) !== query && 'sensitive')}
        />
        <span className="pr-2 pointer-coarse:hidden">
          <Kbd>Esc</Kbd>
        </span>
        <IconButton label="Close" onClick={onClose} className="hidden pointer-coarse:inline-flex">
          <X className="size-4" />
        </IconButton>
      </div>
      <div ref={list} id={`${id}-list`} role="listbox" aria-label="Pages, accounts and actions" className="scrollbar-thin max-h-[min(396px,60dvh)] overflow-y-auto overscroll-contain px-2 pt-1 pb-2">
        {sections.map((s) => (
          <div key={s.group} role="group" aria-labelledby={headingId(s.group)}>
            <div id={headingId(s.group)} className="px-2.5 pt-2.5 pb-1 text-xs font-medium text-ink-3">
              {s.group}
            </div>
            {s.items.map((item) => {
              n += 1;
              const row = n;
              const on = row === active;
              return (
                <div
                  key={item.id}
                  id={optionId(item)}
                  role="option"
                  aria-selected={on}
                  // The focus stays in the field.
                  onMouseDown={(e) => e.preventDefault()}
                  // Moved, not only under a still pointer as the list scrolls past it.
                  onMouseMove={() => row !== active && setAt(row)}
                  onClick={() => onRun(item)}
                  className={cn('flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-[13px] text-ink pointer-coarse:h-11', on && 'bg-accent-soft')}
                >
                  <item.icon className="size-4 shrink-0 text-ink-3" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.hint && <span className="max-w-[45%] shrink-0 truncate text-xs text-ink-3">{item.hint}</span>}
                  {on && (
                    <span className="pointer-coarse:hidden" aria-hidden>
                      <Kbd>↵</Kbd>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="flex items-center gap-4 border-t border-line px-4 py-2 text-xs text-ink-3 pointer-coarse:hidden" aria-hidden>
        <span className="flex items-center gap-1.5">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> move
        </span>
        <span className="flex items-center gap-1.5">
          <Kbd>↵</Kbd> open
        </span>
        <span className="flex items-center gap-1.5">
          <Kbd>Esc</Kbd> close
        </span>
      </div>
      <div role="status" className="sr-only">
        {query.trim() ? plural(rows.length, 'result') : ''}
      </div>
    </>
  );
}

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const focusBack = useFocusBack(open);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={focusBack}
          data-palette
          className="fixed top-3 left-1/2 z-50 flex w-[calc(100vw-24px)] max-w-[560px] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-xl focus:outline-none sm:top-[12vh]"
        >
          <Dialog.Title className="sr-only">Go to a page, an account or an action</Dialog.Title>
          <Contents close={() => onOpenChange(false)} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Mounted each time it is opened, so it starts empty. */
function Contents({ close }: { close: () => void }) {
  const navigate = useNavigate();
  const { data } = useAppData();
  const publicDemo = usePublicDemo();
  const { privacy, togglePrivacy, resolvedTheme, setTheme } = usePrefs();
  const books = useApi<CompanyBooksListItem[]>(['company-books'], '/company-books');
  const imports = useApi<ImportListResponse>(['imports'], '/imports');
  const proposals = useProposals();
  const [query, setQuery] = useState('');
  const dark = resolvedTheme === 'dark';
  // Names and ids only: no figure is handed to it.
  const items = useMemo(
    () =>
      paletteItems({
        earmarks: data.earmarks.length > 0,
        companies: (books.data ?? []).map((c) => ({ id: c.id, name: c.name })),
        accounts: data.accounts,
        publicDemo,
        // Nothing waits for a visitor to the hosted demo, who can review none of it.
        imports: (publicDemo ? [] : (imports.data?.pending ?? [])).map((i) => ({ id: i.id, name: i.document.fileName, status: i.status })),
        proposals: (proposals.data?.pending ?? []).map((v) => ({ id: v.proposal.id, title: v.proposal.title })),
        privacy,
        dark,
      }),
    [data, publicDemo, books.data, imports.data, proposals.data, privacy, dark],
  );
  const run = ({ run: what }: PaletteItem) => {
    close();
    if (what.kind === 'privacy') togglePrivacy();
    else if (what.kind === 'theme') setTheme(dark ? 'light' : 'dark');
    else {
      const before = window.location.href;
      void navigate(what.to);
      // Scroll to top only when navigation actually moved off the current page (respecting unsaved-edit guards).
      requestAnimationFrame(() => {
        if (window.location.href !== before) window.scrollTo({ top: 0 });
      });
    }
  };
  return <PaletteBox items={items} query={query} onQuery={setQuery} onRun={run} onClose={close} />;
}
