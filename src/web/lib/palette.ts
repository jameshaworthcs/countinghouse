// The command palette's contents (components/CommandPalette.tsx draws them): the places to go, what
// it can switch, and what is yours by name. It may be open while someone looks on, and on any page, so
// it never says an amount or an account number, in privacy mode or out of it: it is given names and
// ids only, and a name with a figure in it (a file's, a proposal's) has the figure taken out.

import { Eye, EyeOff, FileText, Moon, Search, Sparkles, Sun, Wallet, type LucideIcon } from 'lucide-react';
import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import type { Account, ImportStatus } from '../../shared/schema';
import { companyPlace, companySubPlaces, inPublicDemo, menuFor, PARTS, type Kept, type Place } from './nav';
import { safeName } from './privacy';

export type PaletteRun = { kind: 'go'; to: string } | { kind: 'privacy' } | { kind: 'theme' };

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  /** What it is, at the end of its row. */
  hint?: string | undefined;
  /** Other words to find it by. */
  words?: string | undefined;
  icon: LucideIcon;
  run: PaletteRun;
}

/** In the order they are listed when nothing is typed. */
export const PALETTE_GROUPS = ['Go to', 'Actions', 'Waiting for you', 'Company books', 'Accounts', 'Search'] as const;
export type PaletteGroup = (typeof PALETTE_GROUPS)[number];

export interface PaletteData extends Kept {
  accounts: Pick<Account, 'id' | 'name' | 'type' | 'status'>[];
  imports: { id: string; name: string; status: ImportStatus }[];
  proposals: { id: string; title: string }[];
  privacy: boolean;
  dark: boolean;
}

const IMPORT_HINTS: Partial<Record<ImportStatus, string>> = { queued: 'Import, being read', processing: 'Import, being read', needs_mapping: 'Import, columns to choose', failed: 'Import, could not be read' };

const go = (p: Place, group: PaletteGroup): PaletteItem => ({ id: `go:${p.to}`, group, label: safeName(p.label), words: p.words, icon: p.icon, run: { kind: 'go', to: p.to } });

/** Everything it can do for this data, before anything is typed. */
export function paletteItems(d: PaletteData): PaletteItem[] {
  const items: PaletteItem[] = [
    // A company is listed under its own heading, so the menu's one entry for them is not needed.
    ...[...menuFor({ earmarks: d.earmarks, companies: [] }), ...PARTS].map((p) => go(p, 'Go to')),
    { id: 'privacy', group: 'Actions', label: d.privacy ? 'Turn privacy mode off' : 'Turn privacy mode on', hint: d.privacy ? 'Shows amounts' : 'Hides amounts', words: 'toggle hide show amounts blur', icon: d.privacy ? Eye : EyeOff, run: { kind: 'privacy' } },
    { id: 'theme', group: 'Actions', label: d.dark ? 'Switch to the light theme' : 'Switch to the dark theme', words: 'toggle light dark mode appearance', icon: d.dark ? Sun : Moon, run: { kind: 'theme' } },
    ...d.imports.map((i): PaletteItem => ({ id: `import:${i.id}`, group: 'Waiting for you', label: safeName(i.name), hint: IMPORT_HINTS[i.status] ?? 'Import to review', words: 'review import document', icon: FileText, run: { kind: 'go', to: `/import/${i.id}` } })),
    ...d.proposals.map((p): PaletteItem => ({ id: `proposal:${p.id}`, group: 'Waiting for you', label: safeName(p.title), hint: 'Proposed fix', words: 'proposal', icon: Sparkles, run: { kind: 'go', to: `/proposals/${p.id}` } })),
    ...d.companies.flatMap((c) => [{ ...go(companyPlace(c), 'Company books'), hint: 'Company' }, ...companySubPlaces(c).map((p) => ({ ...go(p, 'Company books'), hint: safeName(c.name) }))]),
    ...d.accounts.map((a): PaletteItem => ({ id: `account:${a.id}`, group: 'Accounts', label: safeName(a.name), hint: `${ACCOUNT_TYPE_META[a.type].label}${a.status === 'closed' ? ', closed' : ''}`, icon: Wallet, run: { kind: 'go', to: `/accounts/${a.id}` } })),
  ];
  return d.publicDemo ? items.filter(({ run }) => run.kind !== 'go' || inPublicDemo(run.to)) : items;
}

/** How many of a long group are listed before you type: the rest are found by typing. */
const WAITING_SHOWN = 6;
/** And of each group once you do. */
const FOUND_SHOWN = 20;

const plain = (s: string) => s.toLowerCase().replaceAll('’', "'").normalize('NFKD').replace(/\p{M}/gu, '');

/** How well it answers what is typed: 0 when a word of it is nowhere. */
function score(item: PaletteItem, words: string[], whole: string): number {
  const label = plain(item.label);
  const rest = plain(`${item.hint ?? ''} ${item.words ?? ''}`);
  if (label === whole) return 100;
  let total = label.startsWith(whole) ? 40 : 0;
  for (const w of words) {
    const at = label.indexOf(w);
    if (at === 0 || (at > 0 && !/[a-z0-9]/.test(label[at - 1]!))) total += 10;
    else if (at > 0) total += 5;
    else if (rest.split(/[^a-z0-9]+/).some((x) => x.startsWith(w))) total += 2;
    else return 0;
  }
  return total;
}

/** Look for what is typed in the transactions; always there once something is. */
export function searchItem(query: string): PaletteItem {
  const q = query.trim();
  // An amount or a long number you typed is searched for, and not repeated.
  const said = safeName(q) === q ? `‘${q}’` : 'what you typed';
  return { id: 'search', group: 'Search', label: `Search transactions for ${said}`, icon: Search, run: { kind: 'go', to: `/transactions?q=${encodeURIComponent(q)}` } };
}

export interface PaletteSection {
  group: PaletteGroup;
  items: PaletteItem[];
}

/** What to list for what is typed: in sections, the one with the best answer first, and searching last. */
export function paletteSections(items: PaletteItem[], query: string): PaletteSection[] {
  const whole = plain(query.trim());
  if (!whole) {
    return PALETTE_GROUPS.map((group) => {
      const all = items.filter((i) => i.group === group);
      if (group !== 'Waiting for you') return { group, items: all };
      const imports = all.filter((i) => i.id.startsWith('import:'));
      const others = all.filter((i) => !i.id.startsWith('import:'));
      return { group, items: [...imports.slice(0, WAITING_SHOWN), ...others.slice(0, WAITING_SHOWN)] };
    }).filter((s) => s.items.length > 0);
  }
  const words = whole.split(/\s+/);
  const found = PALETTE_GROUPS.map((group) => {
    const scored = items
      .filter((i) => i.group === group)
      .map((item) => ({ item, score: score(item, words, whole) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    return { group, items: scored.slice(0, FOUND_SHOWN).map((x) => x.item), best: scored[0]?.score ?? 0 };
  })
    .filter((s) => s.items.length > 0)
    .sort((a, b) => b.best - a.best);
  return [...found.map(({ group, items: list }) => ({ group, items: list })), { group: 'Search', items: [searchItem(query)] }];
}

/** The row a key moves to, going round at either end; null when the key is not one that moves. */
export function moveTo(key: string, at: number, count: number): number | null {
  if (!count) return null;
  if (key === 'ArrowDown') return (at + 1) % count;
  if (key === 'ArrowUp') return (at - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}
