// The app's places, once for the menu and the command palette: a page added here is in both.

import { ArrowLeftRight, BookOpenCheck, Building2, CalendarCheck, ChartPie, FileCheck, HandCoins, Landmark, LayoutDashboard, Library, MessageCircleQuestion, ReceiptText, Repeat, ScrollText, Settings, SlidersHorizontal, Sparkles, Tags, Telescope, TrendingUp, Upload, Wallet, type LucideIcon } from 'lucide-react';

export interface Place {
  to: string;
  label: string;
  icon: LucideIcon;
  /** The menu marks it only on this very address, not on the pages under it. */
  end?: boolean;
  /** Other words the palette finds it by. */
  words?: string;
}

/** The menu, in its order. */
export const MENU: Place[] = [
  { to: '/', label: 'Overview', icon: LayoutDashboard, end: true, words: 'home dashboard estate net worth' },
  { to: '/accounts', label: 'Accounts', icon: Wallet, words: 'banks balances' },
  /** Only when something is set aside (earmarks.json). */
  { to: '/earmarks', label: 'Set aside', icon: HandCoins, words: 'pots earmarks' },
  /** Only when a company's books are kept here: "Company", or its name when there is one (the company's own routes). */
  { to: '/company', label: 'Company', icon: Building2 },
  { to: '/transactions', label: 'Transactions', icon: ArrowLeftRight, words: 'payments search' },
  { to: '/spending', label: 'Spending', icon: ChartPie, words: 'categories merchants habits' },
  { to: '/projections', label: 'Projections', icon: Telescope, words: 'forecast goals retirement future' },
  { to: '/planning', label: 'Planning', icon: SlidersHorizontal, words: 'lab taper drawdown lisa mortgage runway' },
  { to: '/investments', label: 'Investments & pensions', icon: TrendingUp, words: 'funds shares isa sipp holdings' },
  { to: '/tax', label: 'Tax year', icon: Landmark, words: 'allowances hmrc' },
  { to: '/assumptions', label: 'Assumptions & research', icon: Library, words: 'about you agent jobs funds' },
  { to: '/import', label: 'Import', icon: Upload, words: 'upload statements review documents history' },
  { to: '/ask', label: 'Ask', icon: MessageCircleQuestion, words: 'questions agent' },
  { to: '/sessions', label: 'Agent sessions', icon: ScrollText, words: 'claude jobs transcripts' },
  { to: '/settings', label: 'Settings', icon: Settings, words: 'profile models rules categories data audit' },
];

/** Parts of a page worth going straight to: in the palette only. */
export const PARTS: Place[] = [
  { to: '/spending#budgets', label: 'Budgets', icon: ReceiptText, words: 'monthly limits spending' },
  { to: '/spending#regular-payments', label: 'Regular payments', icon: Repeat, words: 'commitments subscriptions direct debits standing orders bills' },
  { to: '/spending/categorise', label: 'To categorise', icon: Tags, words: 'uncategorised rules payees' },
  { to: '/tax/pay', label: 'Pay', icon: ReceiptText, words: 'payslips salary paye employer' },
  { to: '/tax/capital-gains', label: 'Capital gains', icon: TrendingUp, words: 'cgt sa108 shares disposals gains' },
  { to: '/tax/self-assessment', label: 'Self Assessment', icon: FileCheck, words: 'tax return sa100 hmrc' },
  { to: '/reviews', label: 'Months in review', icon: CalendarCheck, words: 'monthly review' },
  { to: '/import#proposals', label: 'Proposals', icon: Sparkles, words: 'proposed fixes agent' },
  { to: '/settings#feeds', label: 'Feeds & market data', icon: Settings, words: 'trading 212 fx prices exchange rates' },
];

/** What decides which places there are. */
export interface Kept {
  /** Something is set aside. */
  earmarks: boolean;
  /** The companies whose books are kept here. */
  companies: { id: string; name: string }[];
  /** The hosted demo, which leaves out what can't work there. */
  publicDemo?: boolean;
}

/** Settings about running a server of your own: its models, feeds, agents, folders and logs. */
const SERVER_SETTINGS = ['extraction', 'feeds', 'access', 'data', 'audit'];

/**
 * Whether the hosted demo has this place: not what adds data, sets something up, starts an agent or is about the server. One
 * imported document's own page (/import/<id>) stays, as the source of what is recorded from it.
 */
export function inPublicDemo(to: string): boolean {
  const [path = '', part = ''] = to.split('#');
  if (/^\/(import|ask|sessions)\/?$|^\/(ask|sessions|proposals)\/|^\/company\/[^/]+\/ask\/?$/.test(path)) return false;
  if (path === '/settings') return !SERVER_SETTINGS.includes(part);
  return !(path === '/assumptions' && part === 'jobs') && !(path === '/earmarks' && part === 'setup');
}

/** The menu for this data. `match`: what an address begins with when it is this place. */
export function menuFor({ earmarks, companies, publicDemo = false }: Kept): (Place & { match: string })[] {
  return MENU.filter((p) => (!publicDemo || inPublicDemo(p.to)) && (p.to !== '/earmarks' || earmarks) && (p.to !== '/company' || companies.length > 0)).map((p) =>
    p.to === '/company' ? { ...p, to: `/company/${companies[0]!.id}`, label: companies.length === 1 ? companies[0]!.name : p.label, match: '/company/' } : { ...p, match: p.to },
  );
}

const APP = 'Counting House';

/**
 * What the browser's tab says for an address: which page it is, first, so that tabs and history can be told
 * apart and a screen reader says where it has landed. Never a name of yours (an account, a company, a file):
 * a tab's title is not blurred in privacy mode, and stays in the browser's history.
 */
export function titleFor(pathname: string): string {
  const path = pathname.replace(/(?<=.)\/+$/, '');
  const own = path === '/login' ? 'Sign in' : [...MENU, ...PARTS].find((p) => p.to === path)?.label;
  const under: [RegExp, string][] = [
    [/^\/accounts\/[^/]+$/, 'Account'],
    [/^\/company\/[^/]+(\/[^/]+)?$/, 'Company'],
    [/^\/import\/[^/]+$/, 'Import review'],
    [/^\/proposals\/[^/]+$/, 'Proposal'],
    [/^\/sessions\/[^/]+$/, 'Agent session'],
    [/^\/ask\/[^/]+$/, 'Ask'],
    [/^\/tax\/[^/]+$/, 'Tax year'],
  ];
  return `${own ?? under.find(([at]) => at.test(path))?.[1] ?? 'Page not found'} · ${APP}`;
}

/** Each company's books, for the palette, which lists them all. */
export const companyPlace = (c: { id: string; name: string }): Place => ({ to: `/company/${c.id}`, label: c.name, icon: BookOpenCheck, words: 'company books' });

/** Key company sub-pages worth jumping straight to in the palette. */
export const companySubPlaces = (c: { id: string; name: string }): Place[] => [
  { to: `/company/${c.id}/dividends`, label: 'Dividends & salary', icon: HandCoins, words: 'company dividends reserves voucher minutes salary' },
  { to: `/company/${c.id}/ask`, label: 'Company Ask', icon: MessageCircleQuestion, words: 'company ask question books' },
];
