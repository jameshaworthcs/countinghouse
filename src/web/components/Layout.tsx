import { Eye, EyeOff, LogOut, Menu, Monitor, Moon, Search, Sun, X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import type { CompanyBooksListItem, ImportListResponse } from '../../shared/api';
import { api, useApi } from '../lib/api';
import { useAppData, useLiveUpdates } from '../lib/data';
import { useFeedWatch } from './LiveFeed';
import { cn } from '../lib/format';
import { menuFor, titleFor } from '../lib/nav';
import { isEditableElement } from '../lib/paste';
import { usePrefs } from '../lib/prefs';
import { useProposals } from '../lib/proposals';
import { scrollToTop } from '../lib/scroll';
import { isPaletteShortcut } from '../lib/shortcut';
import { GlobalDrop, GlobalPaste } from './Upload';
import { IconButton, Kbd, useMediaQuery, useToast } from './ui';

/** Loaded the first time it is opened: few visits need it, and none before the page is there. */
const loadPalette = () => import('./CommandPalette');
const CommandPalette = lazy(() => loadPalette().then((m) => ({ default: m.CommandPalette })));

const IS_MAC = /mac|iphone|ipad/i.test(navigator.platform);

/** The command palette, opened by its buttons here or by ⌘K (Ctrl+K) from anywhere. */
function usePalette() {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  // Once it has been opened it stays, so closing it gives the focus back to where it was.
  const [loaded, setLoaded] = useState(false);
  const show = useCallback(() => {
    loadPalette().then(
      () => {
        setLoaded(true);
        setOpen(true);
      },
      // The app was updated since this page opened, or it is offline: the page itself, and what is typed on it, stays.
      () => toast({ tone: 'bad', text: 'Couldn’t open the command palette. Reload the page and try again.' }),
    );
  }, [toast]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isPaletteShortcut(e, { mac: IS_MAC, editing: isEditableElement(e.target) }) || e.defaultPrevented) return;
      if (open) {
        e.preventDefault();
        setOpen(false);
        return;
      }
      // A dialog, a drawer or a menu has the page: it is finished with first.
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      e.preventDefault();
      show();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, show]);
  const element = loaded ? (
    <Suspense fallback={null}>
      <CommandPalette open={open} onOpenChange={setOpen} />
    </Suspense>
  ) : null;
  return { show, element };
}

function ThemeButton() {
  const { theme, setTheme } = usePrefs();
  const next = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
  const Icon = theme === 'system' ? Monitor : theme === 'light' ? Sun : Moon;
  return (
    <IconButton label={`Theme: ${theme} (switch to ${next})`} onClick={() => setTheme(next)}>
      <Icon className="size-[18px]" />
    </IconButton>
  );
}

function PrivacyButton() {
  const { privacy, togglePrivacy } = usePrefs();
  return (
    <IconButton label={privacy ? 'Show amounts' : 'Hide amounts (privacy mode)'} onClick={togglePrivacy} className={privacy ? 'bg-accent-soft text-accent' : ''}>
      {privacy ? <EyeOff className="size-[18px]" /> : <Eye className="size-[18px]" />}
    </IconButton>
  );
}

function NavList({ reviewCount, running, onNavigate }: { reviewCount: number; running: number; onNavigate?: () => void }) {
  const { pathname } = useLocation();
  const { data } = useAppData();
  // Companies whose books are kept here, from their own route: never part of your bootstrap.
  const books = useApi<CompanyBooksListItem[]>(['company-books'], '/company-books');
  const kept = books.data ?? [];
  const items = menuFor({ earmarks: data.earmarks.length > 0, companies: kept });
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {items.map((n) => (
        <NavLink
          key={n.match}
          to={n.to}
          end={n.end ?? false}
          onClick={(e) => {
            // The page you're on: stay put (keeping its filters) and go back to the top.
            if (pathname === n.to) {
              e.preventDefault();
              scrollToTop();
            }
            onNavigate?.();
          }}
          className={({ isActive }) =>
            cn('flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors', isActive || (n.match === '/company/' && pathname.startsWith('/company/')) ? 'bg-panel text-ink shadow-sm ring-1 ring-line' : 'text-ink-2 hover:bg-panel-2 hover:text-ink')
          }
        >
          <n.icon className="size-[18px] shrink-0 text-ink-3" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{n.label}</span>
          {n.match === '/company/' && kept.some((c) => c.overdue > 0) && (
            <span className="rounded-full bg-bad-soft px-1.5 text-xs leading-5 font-semibold text-bad-ink tabular-nums" title="Company deadlines overdue">
              {kept.reduce((x, c) => x + c.overdue, 0)}
            </span>
          )}
          {n.to === '/import' && reviewCount > 0 && <span className="rounded-full bg-accent-fill px-1.5 text-xs leading-5 font-semibold text-white tabular-nums">{reviewCount}</span>}
          {n.to === '/sessions' && running > 0 && (
            <span className="flex items-center gap-1 text-xs text-ink-3" title={`${running} agent session${running === 1 ? '' : 's'} running`}>
              <span className="size-2 motion-safe:animate-pulse rounded-full bg-accent" aria-hidden />
              {running} running
            </span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

export function Layout() {
  useLiveUpdates();
  // The optional Trading 212 feed reads often while the app is open (LiveFeed.tsx).
  useFeedWatch();
  const { data } = useAppData();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const palette = usePalette();
  // Turned or widened to where the sidebar shows, there is no menu to hold the focus.
  const sidebar = useMediaQuery('(min-width: 1024px)');
  const imports = useApi<ImportListResponse>(['imports'], '/imports', { refetchInterval: 15_000 });
  const proposals = useProposals();
  // Claude at work (a reading, a job): the live stream refreshes it as sessions start and end.
  const sessions = useApi<{ running: number }>(['sessions', 'running'], '/sessions/running', { refetchInterval: 60_000 });
  const running = sessions.data?.running ?? 0;
  // Imports to review and proposed fixes to decide: both wait for you on the Import page.
  const reviewCount = (imports.data?.pending.filter((p) => p.status === 'review' || p.status === 'needs_mapping' || p.status === 'failed').length ?? 0) + (proposals.data?.pending.length ?? 0);
  useEffect(() => setMenuOpen(false), [location.pathname]);
  useEffect(() => {
    document.title = titleFor(location.pathname);
  }, [location.pathname]);
  const main = useRef<HTMLElement>(null);

  const logout = async () => {
    await api('/auth/logout', { method: 'POST' });
    window.location.assign('/login?signedout=1');
  };

  return (
    <div className="min-h-dvh bg-canvas">
      {/* First to be reached by Tab, and seen only then. It moves the focus itself: the address's own # names a part of a page or one of its tabs. */}
      <a
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          main.current?.focus();
        }}
        className="no-print sr-only rounded-lg bg-accent-fill px-3 py-2 text-sm font-medium text-white focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-3 focus:py-2"
      >
        Skip to the page
      </a>
      <GlobalDrop />
      <GlobalPaste />
      {palette.element}
      {/* Sidebar (desktop) */}
      <aside className="no-print fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-line bg-canvas px-3 py-4 lg:flex">
        <div className="mb-5 flex items-center gap-2 px-2">
          <img src="/favicon.svg" alt="" className="size-7" />
          <div className="leading-tight">
            <div className="text-[15px] font-semibold text-ink">Counting House</div>
            <div className="text-xs text-ink-3">{data.demo ? 'Demo data' : 'Private · local'}</div>
          </div>
        </div>
        <button
          type="button"
          onClick={palette.show}
          aria-haspopup="dialog"
          aria-keyshortcuts="Meta+K Control+K"
          className="mb-3 flex h-9 shrink-0 items-center gap-2.5 rounded-lg border border-line px-2.5 text-[13px] text-ink-3 transition-colors hover:border-line-strong hover:text-ink"
        >
          <Search className="size-4 shrink-0" aria-hidden />
          <span className="flex-1 text-left">Search</span>
          <Kbd>{IS_MAC ? '⌘K' : 'Ctrl K'}</Kbd>
        </button>
        <NavList reviewCount={reviewCount} running={running} />
        <div className="mt-auto flex items-center gap-1 border-t border-line px-1 pt-3">
          <PrivacyButton />
          <ThemeButton />
          {data.user && (
            <IconButton label={`Sign out ${data.user}`} onClick={() => void logout()} className="ml-auto">
              <LogOut className="size-[18px]" />
            </IconButton>
          )}
        </div>
      </aside>

      {/* Top bar (mobile / tablet) */}
      <header className="no-print sticky top-0 z-30 flex items-center gap-2 border-b border-line bg-canvas/95 px-3 py-2 backdrop-blur lg:hidden">
        {/* The menu holds the focus while it is open; Escape, or a tap outside, closes it and gives it back. */}
        <Dialog.Root open={menuOpen && !sidebar} onOpenChange={setMenuOpen}>
          <Dialog.Trigger asChild>
            <IconButton label="Menu">
              <Menu className="size-5" />
            </IconButton>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40 lg:hidden" />
            <Dialog.Content aria-describedby={undefined} className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[calc(100vw-48px)] flex-col overflow-y-auto bg-canvas px-3 py-3 shadow-xl focus:outline-none lg:hidden">
              <div className="mb-3 flex items-center justify-between px-1">
                <Dialog.Title className="font-semibold text-ink">Counting House</Dialog.Title>
                <Dialog.Close asChild>
                  <IconButton label="Close menu">
                    <X className="size-5" />
                  </IconButton>
                </Dialog.Close>
              </div>
              <NavList reviewCount={reviewCount} running={running} onNavigate={() => setMenuOpen(false)} />
              {data.user && (
                <button className="mt-auto flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-ink-2 hover:bg-panel-2" onClick={() => void logout()}>
                  <LogOut className="size-4 shrink-0" /> Sign out
                </button>
              )}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <div className="flex items-center gap-2">
          <img src="/favicon.svg" alt="" className="size-6" />
          <span className="font-semibold text-ink">Counting House</span>
        </div>
        <div className="ml-auto flex items-center">
          <IconButton label="Search" onClick={palette.show} aria-haspopup="dialog">
            <Search className="size-[18px]" />
          </IconButton>
          <PrivacyButton />
          <ThemeButton />
        </div>
      </header>
      <main ref={main} id="main" tabIndex={-1} className="px-4 outline-none pt-5 pb-16 sm:px-6 lg:ml-60 lg:px-8 lg:pt-7">
        <div className="mx-auto max-w-[1280px]">
          {/* Demo data says so on every page, so no screenshot of it can pass for anyone's real finances. */}
          {data.demo && (
            <div role="note" className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-ink px-3 py-2 text-[13px] text-ink-inverse">
              <span className="rounded bg-ink-inverse/15 px-1.5 py-0.5 text-xs font-semibold">Demo data</span>
              <span>An invented person with made-up figures: nothing here is real.</span>
            </div>
          )}
          <Outlet />
        </div>
      </main>
    </div>
  );
}
