// Screenshots of every page in headless Chrome, and a check of each: light, dark and on a phone. It
// saves PNGs to screens/ and fails if any page
//   - logs an error, or never finishes loading;
//   - is wider than the screen, or cuts an amount off at an edge;
//   - leaves an amount readable in privacy mode;
//   - has an accessibility problem axe-core calls critical or serious (scripts/page-checks.ts).
// It also works the command palette by keyboard, and checks that an import cannot be committed before
// all of it is on the page. Run against a server that is already up:
//
//   npm run demo &                                   (demo data, built UI, port 4770)
//   npm run screens -- --base http://127.0.0.1:4770
//
// A server with a login also needs SCREENS_USER and SCREENS_PASSWORD. The script then signs in
// through the login page first, and fails unless that lands in the app on the first try.
//
// `--only <text>` shoots only the pages whose name has it (light, desktop), for a change that
// touches a few pages; add `--dark` or `--mobile` (or both) to shoot those that way instead.
// `--jobs <n>` sets how many pages are open at once.
//
// On the hosted demo (FINANCE_PUBLIC_DEMO=1) it shoots the pages that has, what stands in for one it
// leaves out, and what a refused change says.
//
// It shoots demo data only. A server on real data is refused unless you pass `--allow-real` and an
// `--out` directory outside every git repository: screenshots of your finances never belong in one.
// Nothing of a page is then quoted in what it reports.

import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type CookieData, type Page } from 'puppeteer-core';
import { PROJECT_ROOT } from '../src/server/config';
import { commonDir } from '../src/server/datarepo';
import type { CompanyBooksListItem } from '../src/shared/api';
import { inPublicDemo, menuFor, PARTS } from '../src/web/lib/nav';
import { withoutFigures } from '../src/web/lib/privacy';
import { accessProblems, paletteProblems, privacyProblems, sidewaysProblems } from './page-checks';

const argv = process.argv.slice(2);
const arg = (name: string, fallback: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
};
const base = arg('base', 'http://127.0.0.1:4770');
const out = path.resolve(PROJECT_ROOT, arg('out', 'screens'));
const chrome = process.env.CHROME_BIN ?? '/usr/bin/google-chrome';
const only = arg('only', '');
const dark = argv.includes('--dark');
const mobile = argv.includes('--mobile');
const allowReal = argv.includes('--allow-real');
const jobs = Math.max(1, Number(arg('jobs', '')) || Math.min(8, Math.ceil(os.cpus().length / 3)));
const login = process.env.SCREENS_USER && process.env.SCREENS_PASSWORD ? { user: process.env.SCREENS_USER, password: process.env.SCREENS_PASSWORD } : null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign in through the login page as a person would; returns the session's cookies. */
async function signIn(browser: Browser, creds: { user: string; password: string }): Promise<CookieData[]> {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  // Start at / so the app first learns it is signed out, as on a real visit.
  await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 30_000 });
  await page.waitForSelector('input[autocomplete="current-password"]', { timeout: 15_000 });
  await page.screenshot({ path: path.join(out, 'login.png') });
  problems.push(...(await accessProblems(page)).map((p) => `login: ${p}`));
  await page.type('input[autocomplete="username"]', creds.user);
  await page.type('input[autocomplete="current-password"]', creds.password);
  await page.click('button[type="submit"]');
  // Runs in the page (a string because scripts are type-checked without the DOM library).
  const settled = `(() => {
    if (document.querySelector('aside')) return 'in';
    const password = document.querySelector('input[autocomplete="current-password"]');
    if (password && password.value === '') return 'the login form came back empty';
    return document.querySelector('[role="alert"]')?.textContent || false;
  })()`;
  const outcome = await page
    .waitForFunction(settled, { timeout: 15_000, polling: 50 })
    .then((h) => h.jsonValue())
    .catch(() => 'timed out waiting for the app');
  await page.close();
  if (outcome !== 'in') throw new Error(`Signing in failed: ${String(outcome)}`);
  return await browser.cookies();
}

const problems: string[] = [];

/** How a page is looked at. */
interface Look {
  suffix: string;
  theme: 'light' | 'dark';
  mobile: boolean;
}
const LIGHT: Look = { suffix: '', theme: 'light', mobile: false };
const DARK: Look = { suffix: '-dark', theme: 'dark', mobile: false };
const PHONE: Look = { suffix: '-mobile', theme: 'light', mobile: true };

interface Shot {
  name: string;
  route: string;
  /** What is done on the page before it is shot: a drawer opened, a dialog. The screen is then shot, not the whole page. */
  act?: (page: Page, look: Look) => Promise<void>;
  /** A taller screen, for what `act` opens. */
  height?: number;
  /** Looked for beside the checks every page has. */
  check?: (page: Page) => Promise<string[]>;
}

/** The requests a page has under way. The live-update stream stays open, so it is not one. */
function watchRequests(page: Page): () => number {
  const open = new Set<unknown>();
  // Nor is a document in a frame: the browser's own PDF viewer never says it is done.
  page.on('request', (r) => r.frame() === page.mainFrame() && !r.url().endsWith('/api/events') && open.add(r));
  page.on('requestfinished', (r) => open.delete(r));
  page.on('requestfailed', (r) => open.delete(r));
  return () => open.size;
}

/** Waits until a page has asked for all it needs, drawn it, and stopped moving. */
async function settle(page: Page, requests: () => number): Promise<void> {
  const busy = `Boolean([...document.querySelectorAll('[role="status"]')].some((e) => /^\\s*Loading/.test(e.textContent)) || document.fonts.status !== 'loaded' || document.getAnimations().some((a) => a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity))`;
  let quiet = 0;
  for (const until = Date.now() + 15_000; quiet < 5; ) {
    if (Date.now() > until) throw new Error('it is still loading after 15 seconds');
    quiet = requests() === 0 && !(await page.evaluate(busy)) ? quiet + 1 : 0;
    await sleep(70);
  }
}

async function shoot(browser: Browser, cookies: CookieData[], shot: Shot, look: Look): Promise<string[]> {
  const found: string[] = [];
  // Each page in a profile of its own: they are open side by side, and the theme and privacy mode are kept per profile.
  const context = await browser.createBrowserContext();
  try {
    if (cookies.length) await context.setCookie(...cookies);
    const page = await context.newPage();
    const width = look.mobile ? 390 : 1440;
    await page.setViewport({ width, height: shot.height ?? (look.mobile ? 844 : 900), deviceScaleFactor: 1, isMobile: look.mobile, hasTouch: look.mobile });
    await page.evaluateOnNewDocument((theme: string) => {
      localStorage.setItem('finance.theme', theme);
    }, look.theme);
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !(shot.name === 'refused-change' && /status of 403/.test(msg.text()))) found.push(`console: ${msg.text()}`);
    });
    page.on('pageerror', (err) => found.push((err as Error).message));
    const requests = watchRequests(page);
    await page.goto(`${base}${shot.route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('h1', { timeout: 15_000 });
    await settle(page, requests);
    if (shot.act) {
      await shot.act(page, look);
      await settle(page, requests);
    }
    // A drawer is fixed to the viewport, so it is shot as the viewport shows it.
    await page.screenshot({ path: path.join(out, `${shot.name}${look.suffix}.png`), fullPage: !shot.act });
    found.push(...(await sidewaysProblems(page, width)));
    found.push(...(await accessProblems(page)));
    if (shot.check) found.push(...(await shot.check(page)));
    // Last, as it changes the page. The theme makes no difference to it.
    if (look.theme === 'light') found.push(...(await privacyProblems(page)));
  } catch (err) {
    found.push((err as Error).message);
  } finally {
    await context.close().catch(() => undefined);
  }
  return found;
}

/** The keyboard's way through the command palette, from opening it to where the focus goes after. */
async function workPalette(browser: Browser, cookies: CookieData[]): Promise<string[]> {
  const context = await browser.createBrowserContext();
  const wrong: string[] = [];
  const expect = async (what: string, inPage: string) => {
    const ok = await page.waitForFunction(inPage, { timeout: 5_000, polling: 50 }).then(() => true, () => false);
    if (!ok) wrong.push(what);
  };
  if (cookies.length) await context.setCookie(...cookies);
  const page = await context.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const press = async (key: 'k' | 'Escape' | 'Enter' | 'ArrowDown' | 'ArrowUp' | 'Home' | 'End', ctrl = false) => {
    if (ctrl) await page.keyboard.down('Control');
    await page.keyboard.press(key);
    if (ctrl) await page.keyboard.up('Control');
  };
  const isOpen = `Boolean(document.querySelector('[data-palette]')) && document.activeElement?.getAttribute('role') === 'combobox'`;
  const isShut = `!document.querySelector('[data-palette]')`;
  const marked = (which: string) => `(() => { const o = [...document.querySelectorAll('[data-palette] [role="option"]')]; const id = document.activeElement?.getAttribute('aria-activedescendant'); return o.length > 1 && o.${which}?.id === id && o.${which}.getAttribute('aria-selected') === 'true' && o.filter((x) => x.getAttribute('aria-selected') === 'true').length === 1; })()`;
  try {
    const requests = watchRequests(page);
    await page.goto(`${base}/transactions`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('h1', { timeout: 15_000 });
    await settle(page, requests);
    await page.focus('aside a[href="/accounts"]');
    await press('k', true);
    await expect('Ctrl+K opens it, with the focus in its field', isOpen);
    await expect('its first row is marked', marked('at(0)'));
    await press('ArrowDown');
    await expect('↓ marks the next row', marked('at(1)'));
    await press('End');
    await expect('End marks the last row', marked('at(-1)'));
    await press('ArrowDown');
    await expect('↓ goes round to the first', marked('at(0)'));
    await press('ArrowUp');
    await expect('↑ goes round to the last', marked('at(-1)'));
    await press('Home');
    await expect('Home marks the first row', marked('at(0)'));
    await press('Escape');
    await expect('Esc closes it and gives the focus back', `${isShut} && document.activeElement?.getAttribute('href') === '/accounts'`);
    await press('k', true);
    await expect('it opens again', isOpen);
    await press('k', true);
    await expect('Ctrl+K closes it', isShut);
    // From a field, and to a search of the page it is on already.
    await page.focus('main input[aria-label="Search"]');
    await press('k', true);
    await expect('it opens from a field', isOpen);
    await page.keyboard.type('zzz & no match');
    await expect('typing marks the first answer', marked('at(0)').replace('o.length > 1', 'o.length > 0'));
    await press('Enter');
    await expect('Enter searches the transactions', `${isShut} && new URLSearchParams(location.search).get('q') === 'zzz & no match' && document.querySelector('main input[aria-label="Search"]')?.value === 'zzz & no match'`);
    await press('k', true);
    await expect('it opens after a search', isOpen);
    await page.keyboard.type('privacy');
    await press('Enter');
    await expect('it turns privacy mode on', `${isShut} && document.documentElement.dataset.privacy === 'on'`);
    // The menu of a narrow screen is a dialog: that is finished with first.
    await page.setViewport({ width: 800, height: 900 });
    await page.click('button[aria-label="Menu"]');
    await page.waitForSelector('[role="dialog"]', { timeout: 5_000 });
    await press('k', true);
    await sleep(300);
    await expect('Ctrl+K leaves an open dialog alone', isShut);
  } catch (err) {
    wrong.push((err as Error).message);
  } finally {
    await context.close().catch(() => undefined);
  }
  return wrong.map((w) => `not so: ${w}`);
}

/**
 * An import's bigger editors are loaded when it needs them (components/LazyPart.tsx). While one is on its
 * way, or when it never comes, the page says so and nothing can be committed: you have not seen it all.
 */
async function reviewWaits(browser: Browser, cookies: CookieData[], route: string): Promise<string[]> {
  const wrong: string[] = [];
  for (const comes of [true, false]) {
    const context = await browser.createBrowserContext();
    try {
      if (cookies.length) await context.setCookie(...cookies);
      const page = await context.newPage();
      await page.setRequestInterception(true);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      page.on('request', (r) => {
        const editor = /\/PayslipEditor-/.test(r.url());
        void (editor ? held : Promise.resolve()).then(() => (editor && !comes ? r.abort() : r.continue()));
      });
      const commit = (disabled: boolean) => `(() => { const b = [...document.querySelectorAll('[data-action-bar] button')].filter((x) => x.textContent.startsWith('Commit')); return b.length > 0 && b.every((x) => x.disabled === ${disabled}); })()`;
      const says = (words: string) => `document.querySelector('main')?.textContent.includes('${words}')`;
      const expect = async (what: string, inPage: string) => {
        if (!(await page.waitForFunction(inPage, { timeout: 8_000, polling: 50 }).then(() => true, () => false))) wrong.push(`not so: ${what}`);
      };
      await page.goto(`${base}${route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await expect('it says an editor is loading, and cannot be committed', `${says('Loading the payslip in full')} && ${commit(true)}`);
      release();
      if (comes) await expect('it can be committed once the editor is there', `${says('Keep the payslip in full')} && ${commit(false)}`);
      else await expect('an editor that cannot be loaded says so in its place, and nothing can be committed', `${says('Couldn’t load the payslip in full')} && ${says('Tax figures')} && ${commit(true)}`);
    } catch (err) {
      wrong.push((err as Error).message);
    } finally {
      await context.close().catch(() => undefined);
    }
  }
  return wrong;
}

/** The company page's tabs, by pressing each: a tab added there is shot without being listed here. */
async function companyTabs(browser: Browser, cookies: CookieData[], id: string): Promise<string[]> {
  const context = await browser.createBrowserContext();
  try {
    if (cookies.length) await context.setCookie(...cookies);
    const page = await context.newPage();
    await page.goto(`${base}/company/${id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('main [role="tab"]', { timeout: 15_000 });
    const count = (await page.evaluate(`document.querySelectorAll('main [role="tab"]').length`)) as number;
    const routes: string[] = [];
    for (let i = 0; i < count; i++) {
      await page.evaluate(`document.querySelectorAll('main [role="tab"]')[${i}].click()`);
      await page.waitForFunction(`document.querySelectorAll('main [role="tab"]')[${i}]?.getAttribute('aria-selected') === 'true'`, { timeout: 5_000 });
      routes.push((await page.evaluate('location.pathname')) as string);
    }
    return routes;
  } finally {
    await context.close();
  }
}

async function main() {
  await mkdir(out, { recursive: true });
  const status = (await (await fetch(`${base}/api/auth/status`, { headers: { host: '127.0.0.1' } })).json()) as { configured: boolean };
  if (status.configured && !login) throw new Error('This server has a login: set SCREENS_USER and SCREENS_PASSWORD.');
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu', '--hide-scrollbars'] });
  try {
    await shootAll(browser, status.configured);
  } finally {
    await browser.close();
  }
}

async function shootAll(browser: Browser, configured: boolean) {
  const cookies = configured && login ? await signIn(browser, login) : [];
  if (cookies.length) console.log('✓ login');
  const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const get = async <T>(route: string): Promise<T> => {
    const res = await fetch(`${base}/api${route}`, { headers: { host: '127.0.0.1', cookie } });
    if (!res.ok) throw new Error(`GET /api${route} answered ${res.status}`);
    return (await res.json()) as T;
  };
  // Pages of whatever data is being shot: a small demo has fewer of them.
  const boot = await get<{ accounts: { id: string; type: string }[]; demo?: boolean; publicDemo?: boolean; earmarks?: { id: string }[] }>('/bootstrap');
  // Real data is shot only on purpose, and only into a directory no repository can take in.
  if (!boot.demo) {
    if (!allowReal) throw new Error('This server is not serving demo data. Use the demo (npm run demo), or pass --allow-real with --out <a directory outside every git repository>.');
    if (commonDir(out)) throw new Error(`--allow-real needs --out outside every git repository: ${out} is inside one.`);
    console.log(`! real data: the screenshots in ${out} are yours alone; delete them after viewing`);
  }
  const [{ pending }, txs, proposals, { sessions }, { conversations }, companyGroups, companies, pay, audit] = await Promise.all([
    get<{ pending: { id: string; nothingNew?: unknown; draft?: { sections: unknown[]; hmrc?: unknown[]; payslips?: unknown[]; agreements?: unknown[] } }[] }>('/imports'),
    get<{ total: number }>('/transactions?limit=1'),
    get<{ pending: { proposal: { id: string } }[] }>('/proposals'),
    // Neither is part of the hosted demo.
    boot.publicDemo ? { sessions: [] } : get<{ sessions: { id: string; source: string }[] }>('/sessions'),
    get<{ conversations: { id: string }[] }>('/ask'),
    get<{ records: { id: string }[] }[]>('/company-accounts'),
    get<CompanyBooksListItem[]>('/company-books'),
    get<unknown[]>('/payslips'),
    boot.publicDemo ? { entries: [] } : get<{ entries: unknown[] }>('/audit?limit=1'),
  ]);
  const page = (name: string, route: string | undefined | false): Shot[] => (route ? [{ name, route }] : []);
  const importPage = (name: string, id: string | undefined) => page(name, id && `/import/${id}`);
  // An import to review, and the two kinds that add nothing new, when the data has them.
  const plain = pending.find((p) => !p.nothingNew && !p.draft?.hmrc?.length && !p.draft?.payslips?.length && !p.draft?.agreements?.length) ?? pending.find((p) => !p.nothingNew) ?? pending[0];
  const other = (has: (d: NonNullable<(typeof pending)[number]['draft']>) => unknown) => pending.find((p) => p.draft && has(p.draft) && p.id !== plain?.id)?.id;
  const accountPage = (name: string, type: string) => {
    const id = boot.accounts.find((a) => a.type === type)?.id;
    return page(name, id && `/accounts/${id}`);
  };
  // A company whose books are kept here, on each of its tabs: its deadlines and cash, books, accounts, filing, VAT, Corporation Tax and records.
  const company = companies[0]?.id;
  const tabs = company ? await companyTabs(browser, cookies, company) : [];
  const listed: Shot[] = [
    ...page('overview', '/'),
    ...page('reviews', '/reviews'),
    ...page('accounts', '/accounts'),
    ...page('earmarks', '/earmarks'),
    ...page('earmarks-setup', '/earmarks#setup'),
    ...page('company', company && `/company/${company}`),
    ...tabs.filter((t) => t !== `/company/${company}`).map((t) => ({ name: `company-${t.split('/').pop()!.replace('corporation-tax', 'tax')}`, route: t })),
    ...accountPage('account-current', 'current'),
    ...accountPage('account-savings', 'savings'),
    ...accountPage('account-isa', 'stocks_isa'),
    ...accountPage('account-asset', 'other_asset'),
    ...accountPage('account-pension', 'workplace_pension'),
    ...accountPage('account-director-loan', 'director_loan'),
    // A company's own account (Account.companyId), when the data has one: bootstrap lists yours only.
    ...page('account-company', companyGroups[0]?.records[0] && `/accounts/${companyGroups[0].records[0].id}`),
    ...page('transactions', '/transactions'),
    ...page('spending', '/spending'),
    ...page('spending-categorise', '/spending/categorise'),
    ...page('spending-categorise-rules', '/spending/categorise#rules'),
    ...page('spending-categorise-payees', '/spending/categorise#payees'),
    ...page('spending-categorise-guesses', '/spending/categorise#guesses'),
    ...page('projections', '/projections'),
    // The Planning Lab's tabs: a high earner in the allowance taper, retiring before a pension opens, a home over the LISA cap, and three debts.
    ...page('planning-tax', '/planning?tab=tax'),
    ...page('planning-drawdown', '/planning?tab=drawdown&stop=55'),
    ...page('planning-lisa', '/planning?tab=lisa&price=475000'),
    ...page('planning-debt', '/planning?tab=debt&debts=m_184000_4.6_1180_3_10_2029-06-30~c_3200_24.9_120_0_0~l_7400_7.2_260_0_0'),
    ...page('investments', '/investments'),
    ...page('tax', '/tax'),
    ...page('tax-pay', '/tax/pay'),
    ...page('tax-capital-gains', '/tax/capital-gains'),
    ...page('self-assessment', '/tax/self-assessment'),
    ...page('assumptions', '/assumptions'),
    ...page('assumptions-research', '/assumptions#research'),
    ...page('assumptions-about', '/assumptions#about'),
    ...page('assumptions-jobs', '/assumptions#jobs'),
    ...page('import', '/import'),
    ...importPage('review', plain?.id),
    ...importPage('review-already-here', pending.find((p) => p.nothingNew && p.draft?.sections.length)?.id),
    ...importPage('review-nothing-to-record', pending.find((p) => p.nothingNew && !p.draft?.sections.length)?.id),
    // One of HMRC's pages, with its records and the jobs they are about; a payslip read in full; a schedule of payments (a student finance page).
    ...importPage('review-hmrc', other((d) => d.hmrc?.length)),
    ...importPage('review-payslip', other((d) => d.payslips?.length)),
    ...importPage('review-schedule', other((d) => d.agreements?.length)),
    ...page('proposal', proposals.pending[0] && `/proposals/${proposals.pending[0].proposal.id}`),
    ...page('settings', '/settings'),
    ...['extraction', 'categories', 'rules', 'tax-documents', 'data', 'feeds', 'earmarks', 'access', 'audit', 'health'].flatMap((s) => page(`settings-${s}`, `/settings#${s}`)),
    ...page('ask', '/ask'),
    ...page('ask-conversation', conversations[0] && `/ask/${conversations[0].id}`),
    ...page('sessions', '/sessions'),
    // One with its transcript, when the data has one; else the first listed.
    ...page('session', sessions[0] && `/sessions/${(sessions.find((x) => x.source === 'recorded') ?? sessions[0]).id}`),
  ];
  // A page in the menu that is not listed above (a new one) is shot under its address.
  const routes = new Set(listed.map((s) => s.route));
  const more = [...menuFor({ earmarks: true, companies }), ...PARTS].filter((p) => !routes.has(p.to) && !p.to.includes('#')).map((p) => ({ name: p.to.slice(1).replaceAll('/', '-'), route: p.to }));

  const openPalette = async (p: Page, look: Look) => {
    if (look.mobile) await p.click('header button[aria-label="Search"]');
    else {
      await p.keyboard.down('Control');
      await p.keyboard.press('k');
      await p.keyboard.up('Control');
    }
    await p.waitForSelector('[data-palette]', { timeout: 5_000 });
  };
  const acted: Shot[] = [
    { name: 'command-palette', route: '/', act: openPalette, check: paletteProblems },
    {
      name: 'command-palette-search',
      route: '/',
      act: async (p, look) => {
        await openPalette(p, look);
        await p.keyboard.type('isa');
      },
      check: paletteProblems,
    },
    // Why the total changed, over the tax year, with a line and its largest payments open.
    {
      name: 'overview-why-changed',
      route: '/',
      height: 2200,
      act: async (p: Page) => {
        const card = '#why-changed';
        // Nothing to explain yet: the page as it is.
        if (!(await p.$(card))) return;
        await p.click(`${card} [role="radio"]::-p-text(Tax year)`);
        await p.waitForFunction(`document.querySelectorAll('${card} [aria-checked="true"]')[0]?.textContent === 'Tax year' && !document.querySelector('${card} .opacity-60')`, { timeout: 5_000 });
        await p.click(`${card} button[aria-expanded]`);
        await p.click(`${card} summary`);
      },
    },
    // The transaction drawer, with the form for correcting a misread value open. A fresh data directory has none to open.
    ...(txs.total > 0
      ? [
          {
            name: 'transaction-drawer',
            route: '/transactions',
            height: 1500,
            act: async (p: Page) => {
              const row = await p.$('main button.min-w-0.text-left');
              if (!row) throw new Error('no transaction row to open');
              await row.click();
              await p.waitForSelector('[role="dialog"]', { timeout: 5_000 });
              await p.click('[role="dialog"] summary::-p-text(Correct a misread)');
            },
          },
        ]
      : []),
    // The audit log with its latest entry open: who, from where, what it sent and changed.
    ...(audit.entries.length
      ? [
          {
            name: 'settings-audit-entry',
            route: '/settings#audit',
            height: 1400,
            act: async (p: Page) => {
              const row = await p.$('main li > button[aria-expanded]');
              if (!row) throw new Error('no audit entry to open');
              await row.click();
            },
          },
        ]
      : []),
    // Set aside with a payment to check open in the decision dialog: its parts, and their effect on the figure.
    ...(boot.earmarks?.length
      ? [
          {
            name: 'earmarks-decide',
            route: '/earmarks',
            act: async (p: Page) => {
              const decide = await p.$('main button::-p-text(Decide…)');
              // Nothing to check (a sparse demo): the page as it is.
              if (!decide) return;
              await decide.click();
              await p.waitForSelector('[role="dialog"]', { timeout: 5_000 });
              // The effect is worked out after a short pause.
              await sleep(700);
            },
          },
        ]
      : []),
    // Tax year → Pay with a payslip open: its PDF beside what was read from it (the reading first on a phone).
    ...(pay.length
      ? [
          {
            name: 'tax-pay-payslip',
            route: '/tax/pay',
            act: async (p: Page) => {
              const kept = (await p.$('main button[title^="See the payslip beside"]')) ?? (await p.$('main button[title^="See what was read"]'));
              if (!kept) throw new Error('no payslip to open');
              await kept.click();
              await p.waitForSelector('[role="dialog"]', { timeout: 5_000 });
              // The PDF is drawn by the browser's own viewer, which says nothing when it is done.
              await sleep(1000);
            },
          },
        ]
      : []),
    // What re-applying categorisation would change, before anything is written, with the first
    // group's payments open to choose for.
    {
      name: 'settings-rules-reapply',
      route: '/settings#rules',
      height: 1500,
      act: async (p) => {
        await p.click('main button::-p-text(Preview re-applying to history)');
        await p.waitForSelector('main ::-p-text(would change)', { timeout: 15_000 });
        const show = await p.waitForSelector('main button::-p-text(Show the)', { timeout: 3_000 }).catch(() => null);
        if (!show) return;
        await show.click();
        await p.waitForSelector('main ::-p-text(Hide the payments)', { timeout: 5_000 });
        // A category of yours for all of the first payee's payments, and "always".
        const all = await p.$('main select[aria-label^="All "]');
        if (!all) return;
        await p.select('main select[aria-label^="All "]', 'coffee');
        await p.click('main ::-p-text(Always: a rule)');
        await p.waitForSelector('main ::-p-text(in all)', { timeout: 5_000 });
      },
    },
  ];

  // Pressed there, each of these asks for a preview, which the hosted demo refuses with every other POST.
  const previews = ['earmarks-decide', 'settings-rules-reapply'];
  const inDemo: Shot[] = [
    ...[...listed, ...more, ...acted].filter((s) => inPublicDemo(s.route) && !s.route.startsWith('/import/') && !previews.includes(s.name)),
    // A document already recorded, which keeps its page there as the source of its figures.
    ...(boot.publicDemo ? importPage('recorded-document', (await get<{ items: { id: string }[] }>('/imports/history')).items[0]?.id) : []),
    { name: 'not-in-demo', route: '/ask' },
    {
      name: 'refused-change',
      route: '/settings',
      act: async (p: Page) => {
        // The browser logs the refusal itself, which is what is wanted here.
        const said = `[...document.querySelectorAll('.toasts > *')].filter((t) => t.textContent.includes('read-only')).length === 1`;
        await p.type('main input[type="text"], main input:not([type])', ' Example');
        await p.click('main button::-p-text(Save)');
        await p.waitForFunction(said, { timeout: 5_000 });
      },
    },
  ];
  const shots = (boot.publicDemo ? inDemo : [...listed, ...more, ...acted]).filter((s) => s.name.includes(only));
  if (!shots.length) throw new Error(`No page has “${only}” in its name.`);
  const looks: Look[] = only ? [{ suffix: `${dark ? '-dark' : ''}${mobile ? '-mobile' : ''}`, theme: dark ? 'dark' : 'light', mobile }] : [LIGHT, DARK, PHONE];
  const say = (what: string, found: string[]) => {
    console.log(`${found.length ? '✗' : '✓'} ${what}`);
    // Real data is never quoted: only what is wrong, and where.
    for (const f of found) problems.push(`${what}: ${boot.demo ? f : withoutFigures(f).replace(/“[^”]*”/g, '“…”')}`);
  };
  const work = looks.flatMap((look) => shots.map((shot) => async () => say(`${shot.name}${look.suffix}`, await shoot(browser, cookies, shot, look))));
  if (!only || 'command-palette'.includes(only)) work.unshift(async () => say('the command palette by keyboard', await workPalette(browser, cookies)));
  const payslipReview = shots.find((s) => s.name === 'review-payslip');
  if (payslipReview) work.unshift(async () => say('an import waits for all its editors', await reviewWaits(browser, cookies, payslipReview.route)));
  const queue = work.values();
  await Promise.all(Array.from({ length: jobs }, async () => { for (const next of queue) await next(); }));
  console.log(`\n${shots.length * looks.length} screenshots in ${out}`);
}

try {
  await main();
} catch (err) {
  console.error(`screens: ${(err as Error).message}`);
  process.exit(1);
}
if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log('No page logs an error, runs off the side, shows an amount in privacy mode, or has a serious accessibility problem.');
