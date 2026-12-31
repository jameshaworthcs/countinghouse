// The company pages' second phase on the page (src/web/components/Company*.tsx), rendered to markup as the
// browser first draws them: what each says, what it leaves readable in privacy mode, and the sums and
// shapes its forms send. Every company, name and figure here is invented.

import { readdir, readFile } from 'node:fs/promises';
import fc from 'fast-check';
import { MutationObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import type { CompanyAccountsResponse, CompanyAskListResponse, CompanyBooksResponse, CompanyCodingResponse, CompanyDividendsResponse, CompanyFilingResponse, DividendView, FiledVatChange, IxbrlReadiness, SalaryDividendRow, VatFlatRateView } from '../src/shared/api';
import type { AskAnswer, AskTurn } from '../src/shared/ask';
import { dividendProblems } from '../src/shared/company-books';
import { toMinor } from '../src/shared/money';
import { SalaryDividendInputSchema, VatSchemeChangeSchema, type CompanyDividendInput, type SalaryDividendInput, type VatSchemeChange } from '../src/shared/schema';
import { salaryDividendModel } from '../src/server/analytics/director-pack';
import { dividendSums, givenBy, splitDividend } from '../src/web/lib/dividend';
import { figureParts } from '../src/web/lib/privacy';

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;
const mod: Record<string, Record<string, unknown>> = {};
let privacy = 'off';

/** A save as a form is drawn while it is on its way, or once it was refused: undefined, the form's own. */
const held = vi.hoisted(() => ({ save: undefined as Record<string, unknown> | undefined }));
vi.mock('../src/web/lib/filed-vat', async (original) => {
  const own = await original<Record<string, unknown>>();
  return { ...own, useFiledVatSave: (...a: unknown[]) => held.save ?? (own.useFiledVatSave as (...a: unknown[]) => unknown)(...a) };
});

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'finance.privacy' ? privacy : null), setItem: () => undefined });
  const names = ['CompanyIxbrl', 'CompanyVatScheme', 'CompanyDividends', 'CompanySalaryModel', 'CompanyAskTab', 'CompanyRestated', 'CompanyLedger', 'CompanyChecks', 'CompanySettings', 'ui'];
  await Promise.all([...names.map(async (n) => (mod[n] = await web(`components/${n}.tsx`))), ...['prefs.tsx', 'filed-vat.ts', 'api.ts', 'errors.ts', 'percent.ts'].map(async (f) => (mod[f.split('.')[0]!] = await web(`lib/${f}`)))]);
});
beforeEach(() => {
  privacy = 'off';
  held.save = undefined;
});

const CO = 'example-studio';
/** A component as the page first draws it, its answers from the server already there. */
function draw(file: string, name: string, props: Record<string, unknown>, data: [unknown[], unknown][] = [], at = '/'): string {
  const client = new QueryClient();
  for (const [key, value] of data) client.setQueryData(key, value);
  const page: ReactNode = createElement(mod[file]![name] as Any, props);
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [at] }, createElement(QueryClientProvider, { client }, createElement(mod.prefs!.PrefsProvider as Any, null, page))));
}
const text = (html: string) =>
  pieces(html)
    .map((p) => p.text)
    .join('')
    .replace(/\s+/g, ' ');
/** Amounts privacy mode leaves readable, in the text and in what is never blurred: titles, labels, sliders. */
const leaks = (html: string): string[] => [
  ...pieces(html).flatMap((p) => (!p.hidden && !p.open && figureParts(p.text).some((x) => x.figure) ? [p.text] : [])),
  ...[...html.matchAll(/\s(?:title|aria-label|aria-valuetext)="([^"]*)"/g)].map((m) => m[1]!).filter((t) => figureParts(t).some((x) => x.figure)),
  ...[...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]).filter((t) => t.includes('type="range"') || (t.includes('inputMode="decimal"') && /value="[^"]*\d/.test(t) && !/class="[^"]*\bsensitive\b/.test(t))),
];
/** Every field has a name: a label around it or for it, or a label of its own. */
const unnamed = (html: string): string[] => {
  const labels = new Set([...html.matchAll(/<label[^>]*\sfor="([^"]+)"/g)].map((m) => m[1]));
  return [...html.matchAll(/<(?:input|select|textarea)\b([^>]*)>/g)].flatMap((f) => {
    const id = /\bid="([^"]+)"/.exec(f[1]!)?.[1];
    return (id && labels.has(id)) || /aria-label="[^"]+"/.test(f[1]!) || html.lastIndexOf('<label', f.index) > html.lastIndexOf('</label>', f.index) ? [] : [f[0]];
  });
};

/** What privacy mode leaves readable at all, amounts or not. */
const readable = (html: string): string =>
  pieces(html)
    .filter((p) => !p.hidden)
    .map((p) => p.text)
    .join(' ')
    .replace(/\s+/g, ' ');
/** Links among words told apart by colour alone. */
const plainLinks = (html: string): string[] => [...html.matchAll(/<a\b[^>]*class="([^"]*)"/g)].map((m) => m[1]!).filter((c) => /\btext-accent\b/.test(c) && !/(?:^|\s)underline\b/.test(c));

describe('the company page', () => {
  it('fetches each tab when it is opened: only the Overview comes with the page', async () => {
    const page = await readFile(new URL('../src/web/pages/Company.tsx', import.meta.url), 'utf8');
    for (const tab of ['CompanyLedger', 'CompanyAccounts', 'CompanyFiling', 'CompanyVat', 'CompanyTax', 'CompanyDividends', 'CompanyAskTab', 'CompanySettings', 'CompanyFilings']) {
      expect(page, tab).toMatch(new RegExp(`lazy\\(\\(\\) => import\\('../components/${tab}'\\)`));
      expect(page, tab).not.toMatch(new RegExp(`^import [^\\n]*components/${tab}'`, 'm'));
    }
    expect(page).toContain('<Suspense');
  });

  it('wraps its longest buttons, which are wider than a 320px screen in some fonts', async () => {
    for (const [file, words] of [['CompanyVat', 'Show the 12 months to each month’s end'], ['CompanyFiling', 'Record it as your shares’ value']] as const) {
      const source = await readFile(new URL(`../src/web/components/${file}.tsx`, import.meta.url), 'utf8');
      const button = source.slice(source.lastIndexOf('<Button', source.indexOf(words)), source.indexOf(words));
      expect(button, file).toMatch(/className="[^"]*\bh-auto\b[^"]*\bwhitespace-normal\b/);
    }
  });

  it('has no zod of its own in the web app', async () => {
    const root = new URL('../src/web/', import.meta.url);
    const using: string[] = [];
    for (const f of (await readdir(root, { recursive: true })).filter((x) => /\.tsx?$/.test(x))) if (/from 'zod'/.test(await readFile(new URL(f, root), 'utf8'))) using.push(f);
    expect(using).toEqual([]);
  });
});

describe('approval and iXBRL files', () => {
  const period = { start: '2025-11-01', end: '2026-10-31' };
  const filing = (over: Partial<CompanyFilingResponse> = {}) => ({ company: { id: CO, name: 'Example Studio Ltd' }, period, approval: { line: '', date: '2026-12-10', director: 'Jo Bloggs', registeredOffice: '1 Example Street' }, ...over }) as CompanyFilingResponse;
  const ready = (over: Partial<IxbrlReadiness> = {}): IxbrlReadiness => ({ company: { id: CO, name: 'Example Studio Ltd' }, period, ready: true, blockers: [], profitAndLoss: { ready: true, blockers: [] }, warnings: [], taxonomy: { suite: 'FRC 2026', schemaRef: '' }, approval: filing().approval, trading: { dormant: false, status: 'trading' }, fileName: 'accounts.xhtml', disclaimer: '', ...over });
  const card = (v: CompanyFilingResponse, r: IxbrlReadiness) => draw('CompanyIxbrl', 'IxbrlCard', { v, companyId: CO }, [[['company-ixbrl', CO, period.end], r]]);
  const downloads = (html: string) => [...html.matchAll(/<button\b([^>]*)>(?:(?!<\/button>).)*Download<\/button>/gs)].map((m) => m[1]!);

  it('offers both files when both can be made, and says they go nowhere', () => {
    const html = card(filing(), ready());
    expect(downloads(html)).toHaveLength(2);
    for (const b of downloads(html)) expect(b).not.toContain('disabled=""');
    expect(text(html)).toContain('nothing is sent to Companies House or HMRC');
    expect(unnamed(html)).toEqual([]);
  });

  it('holds back only what is not ready, says why, and ties the reason to the button', () => {
    const html = card(filing(), ready({ profitAndLoss: { ready: false, blockers: [{ key: 'principal-activities', text: 'Say what the company did in the period.' }] }, warnings: ['It has net liabilities of £4,321.00.'] }));
    const [house, hmrc] = downloads(html);
    expect(house).not.toContain('disabled=""');
    expect(hmrc).toContain('disabled=""');
    const why = /aria-describedby="([^"]+)"/.exec(hmrc!)![1]!;
    expect(html.slice(html.indexOf(`id="${why}"`))).toContain('Say what the company did in the period.');
    expect(text(html)).toContain('these do not stop the files');
    expect(leaks(html)).toEqual([]);
  });

  it('asks nothing of what a filing already states, but what the company did', () => {
    const html = card(filing({ filing: { filedOn: '2026-12-12', lines: [], matches: true } }), ready());
    const fields = [...html.matchAll(/<input\b[^>]*>/g)].map((m) => m[0]);
    expect(fields).toHaveLength(4);
    expect(fields.filter((f) => f.includes('disabled=""'))).toHaveLength(3);
  });
});

describe('VAT schemes', () => {
  const rowsOf = (v: unknown) => (mod.CompanyVatScheme!.schemeRowsOf as (v: unknown) => Record<string, unknown>[])(v);
  const bodyOf = (rows: unknown) => (mod.CompanyVatScheme!.schemeBody as (r: unknown) => { scheme: string; schemeHistory: VatSchemeChange[] })(rows);

  it('reads what is recorded and gives back the same', () => {
    const history: VatSchemeChange[] = [
      { effectiveFrom: '2025-04-01', scheme: 'flat-rate', flatRateSector: 'advertising', firstYearDiscount: true },
      { effectiveFrom: '2026-04-01', scheme: 'standard' },
    ];
    expect(bodyOf(rowsOf({ registeredFrom: '2024-04-01', scheme: 'cash', schemeHistory: history }))).toEqual({ scheme: 'cash', schemeHistory: history });
  });

  it('gives a flat rate from registration its sector in the history, dated that day, and shows it once', () => {
    const recorded = { registeredFrom: '2024-04-01', scheme: 'flat-rate', schemeHistory: [{ effectiveFrom: '2024-04-01', scheme: 'flat-rate', limitedCostTrader: true, turnoverMethod: 'basic' }] };
    expect(rowsOf(recorded)).toHaveLength(1);
    expect(bodyOf(rowsOf(recorded))).toEqual({ scheme: 'flat-rate', schemeHistory: recorded.schemeHistory });
  });

  it('sends nothing of the Flat Rate Scheme with another scheme, and no percentage beside a limited cost trader’s', () => {
    const row = { from: '2024-04-01', scheme: 'standard', sector: 'advertising', percent: '11', limitedCost: true, firstYear: true, turnover: 'basic' };
    expect(bodyOf([row])).toEqual({ scheme: 'standard', schemeHistory: [] });
    expect(bodyOf([{ ...row, scheme: 'flat-rate', turnover: 'cash', firstYear: false }]).schemeHistory).toEqual([{ effectiveFrom: '2024-04-01', scheme: 'flat-rate', flatRateSector: 'advertising', limitedCostTrader: true }]);
  });

  it('names each return a change would move, with every figure hidden in privacy mode', () => {
    const periods: FiledVatChange[] = [{ periodEnd: '2026-06-30', scheme: { before: 'cash', after: 'flat-rate' }, boxes: [{ box: 1, before: 170_001, after: 112_200 }, { box: 6, before: 8584, after: 10_200 }] }, { periodEnd: '2026-09-30', gone: true }];
    const html = draw('CompanyVatScheme', 'FiledPeriodsMoved', { periods });
    expect(text(html)).toContain('Return to 30 Jun 2026: Cash accounting becomes Flat Rate Scheme');
    expect(text(html)).toContain('£1,700.01 → £1,122.00');
    expect(text(html)).toContain('£8,584 → £10,200');
    expect(text(html)).toContain('would no longer be for one of its VAT periods');
    expect(leaks(html)).toEqual([]);
  });

  const FILED: FiledVatChange[] = [{ periodEnd: '2026-06-30', scheme: { before: 'cash', after: 'flat-rate' } }, { periodEnd: '2026-09-30', gone: true }];
  const scheme = { registeredFrom: '2024-04-01', scheme: 'cash', schemeHistory: [{ effectiveFrom: '2026-10-01', scheme: 'flat-rate', flatRateSector: 'advertising' }], now: { effectiveFrom: '2026-10-01', scheme: 'flat-rate' }, warnings: [], schemes: [{ id: 'cash', label: 'Cash accounting' }, { id: 'flat-rate', label: 'Flat Rate Scheme' }], sectors: [{ id: 'advertising', label: 'Advertising', percent: 11 }] };
  const books = { company: { id: CO, name: 'Example Studio Ltd' }, books: { incorporatedOn: '2024-04-01', periods: [{ start: '2024-04-01', end: '2025-03-31' }], ctPeriods: [], filings: [], updatedAt: '2026-12-01T10:00:00.000Z', vat: { registeredFrom: '2024-04-01', scheme: 'cash', schedule: [{ from: '2024-04-01', stagger: 'quarterly-1' }] } }, periods: { accounts: [], ct: [] }, deadlines: [] } as unknown as CompanyBooksResponse;
  const forms: [string, () => string][] = [
    ['the scheme', () => draw('CompanyVatScheme', 'SchemeForm', { v: scheme, companyId: CO, booksUpdatedAt: 'x', onClose: () => undefined })],
    ['the settings', () => draw('CompanySettings', 'BooksForm', { view: books })],
  ];
  const state = (over: Record<string, unknown>) => ({ saving: false, error: null, filed: [], save: () => undefined, confirm: () => undefined, edited: () => undefined, ...over });

  it.each(forms)('lets nothing on %s form be changed while a save is on its way', (_, form) => {
    held.save = state({ saving: true });
    const html = form();
    const inside = /<fieldset disabled=""[^>]*>[^]*<\/fieldset>/.exec(html)![0];
    const controls = (x: string) => x.match(/<(?:input|select|textarea|button)\b/g)!.length;
    expect(controls(inside)).toBeGreaterThan(3);
    // Whatever is outside it is disabled itself: Save, and Cancel.
    for (const b of html.replace(inside, '').matchAll(/<(?:input|select|textarea|button)\b[^>]*>/g)) expect(b[0]).toContain('disabled=""');
    held.save = state({});
    expect(form()).not.toMatch(/<fieldset disabled/);
  });

  it.each(forms)('says aloud on %s form what a save would move, and holds Save until it is answered', (_, form) => {
    held.save = state({ error: new Error('Confirm it only to put right a scheme recorded wrongly.'), filed: FILED });
    const html = form();
    const asked = /<div role="alert" tabindex="-1"[^>]*>[^]*/.exec(html)![0];
    expect(text(asked)).toContain('This would move 2 returns already filed');
    expect(text(asked)).toContain('Return to 30 Jun 2026');
    expect(text(asked)).toContain('Save it, and change what those returns are compared with');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
  });

  it('asks only of the change that was sent: an edit made on the way takes the question with it', async () => {
    const refusalOf = mod['filed-vat']!.refusalOf as (s: unknown, revision: number) => { error: unknown; filed: FiledVatChange[] };
    const ApiError = mod.api!.ApiError as new (m: string, status: number, code?: string, data?: unknown) => Error;
    let refuse: (e: Error) => void = () => undefined;
    const save = new MutationObserver<unknown, Error, { revision: number; confirm?: string[] }>(new QueryClient(), { mutationFn: () => new Promise((_, no) => (refuse = no)) });
    const sent = save.mutate({ revision: 3 }).catch(() => undefined);
    await vi.waitFor(() => expect(save.getCurrentResult().isPending).toBe(true));
    // Edited to revision 4 while revision 3 is on its way.
    refuse(new ApiError('It would move two returns.', 422, 'filed-vat-periods', { filedPeriods: FILED }));
    await sent;
    const answered = save.getCurrentResult();
    expect(refusalOf(answered, 4)).toEqual({ error: null, filed: [] });
    expect(refusalOf(answered, 3)).toMatchObject({ filed: FILED });
    // Refused for another reason, it is said and nothing is asked.
    expect(refusalOf({ error: new ApiError('The books changed.', 409), variables: { revision: 3 } }, 3)).toMatchObject({ error: { status: 409 }, filed: [] });
  });

  it('takes back what was being confirmed with every edit, whatever has been answered', async () => {
    const source = (f: string) => readFile(new URL(`../src/web/components/${f}.tsx`, import.meta.url), 'utf8');
    // One way in to what each form holds, and it begins another revision, always.
    const [vat, settings] = await Promise.all([source('CompanyVatScheme'), source('CompanySettings')]);
    expect(vat).toMatch(/const setRows = \([^\n]*\n\s*edited\(\);\s*setRowsState\(f\);/);
    expect(vat.match(/setRowsState\(/g)).toHaveLength(1);
    expect(settings).toMatch(/const set = \(patch: Partial<Draft>\) => \{\s*edited\(\);\s*setD\(/);
    expect(settings.match(/setD\(/g)).toHaveLength(1);
  });

  it('says what is wrong with a percentage before it is sent, and sends only one the books take', () => {
    const problem = (percent: string, over = {}) => (mod.CompanyVatScheme!.percentProblem as (r: unknown) => string | undefined)({ scheme: 'flat-rate', limitedCost: false, percent, ...over });
    for (const bad of ['1.2.3', '1e2', '-5', '250', 'x', '%', '100.01', '1,5']) expect(problem(bad), bad).toBe('A percentage from 0 to 100, such as 12.5.');
    expect(problem('12.345')).toBe('At most two decimal places.');
    for (const fine of ['', ' ', '12.5', '12.5%', '12.', '.5', '0', '100']) {
      expect(problem(fine), fine).toBeUndefined();
      const row = { from: '2026-10-01', scheme: 'flat-rate', sector: 'advertising', percent: fine, limitedCost: false, firstYear: false, turnover: 'cash' };
      expect(VatSchemeChangeSchema.safeParse(bodyOf([row]).schemeHistory[0]).success, fine).toBe(true);
    }
    // One no longer asked for is not in the way.
    expect(problem('1.2.3', { limitedCost: true })).toBeUndefined();
    expect(problem('1.2.3', { scheme: 'cash' })).toBeUndefined();
  });

  it('puts a refusal of the server’s own check in the page’s words, and leaves every other as it is', () => {
    held.save = state({ error: new Error('schemeHistory.0.flatRatePercent: Invalid input: expected number, received null') });
    expect(text(forms[0]![1]())).toContain('Check “Its own percentage”, then try again.');
    held.save = state({ error: new Error('books.periods.0.start: Invalid ISO date; books.ctPeriods.1.end: Invalid ISO date') });
    expect(text(forms[1]![1]())).toContain('Check “Accounting periods that differ” and “Corporation Tax periods that differ”, then try again.');
    const plain = mod.errors!.plainRefusal as (m: string, n: Record<string, string>) => string;
    for (const said of ['Example Studio Ltd’s books changed since you opened them: reload and make your change again.', 'It is paid (1 Dec 2026) before it is declared (15 Dec 2026).']) expect(plain(said, {})).toBe(said);
    for (const raw of ['x.0.y: Invalid input', ': Unrecognized key: "z"']) expect(plain(raw, {})).toBe('Something here is not in a form that can be used. Check each field, then try again.');
  });

  it('shows the scheme and its warnings, the law’s own limit readable and the company’s turnover not', () => {
    const v = { registeredFrom: '2024-04-01', scheme: 'cash', schemeHistory: [{ effectiveFrom: '2026-10-01', scheme: 'flat-rate', flatRateSector: 'advertising' }], now: { effectiveFrom: '2026-10-01', scheme: 'flat-rate' }, warnings: ['Its taxable turnover was £162,340.10, over the £150,000 limit for joining (VAT Notice 733 para 3.1).'], schemes: [], sectors: [{ id: 'advertising', label: 'Advertising', percent: 11 }] };
    const html = draw('CompanyVatScheme', 'VatSchemeCard', { companyId: CO, booksUpdatedAt: 'x' }, [[['company-vat-scheme', CO], v]]);
    expect(text(html)).toContain('Flat Rate Scheme, Advertising, 11%');
    expect(html).toMatch(/data-public="true"[^>]*>£150,000</);
    expect(leaks(html)).toEqual([]);
  });

  it('works out a flat rate return with every amount hidden but the limit', () => {
    const f: VatFlatRateView = { turnoverMethod: 'cash', segments: [{ start: '2026-10-01', end: '2026-12-31', percent: 10, basePercent: 11, discount: 1, from: 'sector', sector: 'Advertising', turnover: 1_040_000, vat: 104_000 }], turnover: 1_040_000, vat: 104_000, outside: { vat: 0, value: 0 }, capitalGoods: [], notReclaimed: 12_051, joined: [], limitedCost: { goods: 0, percentOfTurnover: 20_800, share: 25_000, below: true, flagged: false }, exit: { income: 4_100_000, limit: 230_000, over: false }, difference: 46_883, warnings: ['At most £0.00 could be relevant goods.'], problems: [] };
    const html = draw('CompanyVatScheme', 'FlatRateCard', { f });
    expect(text(html)).toContain('11% less 1 in the first year');
    expect(html).toMatch(/data-public="true"[^>]*>£230,000</);
    expect(leaks(html)).toEqual([]);
  });
});

describe('the day it was invoiced, and earlier periods', () => {
  it('offers only periods over before the journal’s own began', () => {
    const correctable = mod.CompanyLedger!.correctable as (p: { start: string; end: string }[], date: string) => { end: string }[];
    const periods = [{ start: '2023-05-02', end: '2024-10-31' }, { start: '2024-11-01', end: '2025-10-31' }, { start: '2025-11-01', end: '2026-10-31' }];
    expect(correctable(periods, '2026-05-01').map((p) => p.end)).toEqual(['2025-10-31', '2024-10-31']);
    expect(correctable(periods, '2024-10-31')).toEqual([]);
    expect(correctable(periods, '2027-01-01')).toEqual([]);
  });

  it('shows the period before as first stated and restated, only where it changed', () => {
    const line = (l: string, label: string, prior: number) => ({ line: l, label, codes: [], exact: 0, whole: 0, prior });
    const view = {
      comparative: { start: '2024-11-01', end: '2025-10-31', sheet: 'filed', profit: true, restated: true, label: 'Restated', before: { lines: [{ line: 'C', whole: 94_492 }, { line: 'J', whole: 0 }, { line: 'K', whole: 96_000 }], profit: 1_250_000 } },
      balanceSheet: { lines: [line('C', 'Current assets', 94_492), line('J', 'Accruals and deferred income', 450), line('K', 'Capital and reserves', 95_550)] },
      profitAndLoss: { prior: { profitBeforeTax: 0, tax: 0, profit: 1_205_000 } },
      priorPeriodAdjustments: { openingReserves: { original: 9_598_000, adjustment: -45_000, restated: 9_553_000 }, journals: [{ journalId: 'j', date: '2026-10-20', memo: 'A bill of £450.00 left out', reason: 'A bill of £450.00 was left out', forPeriodId: '2025-10-31', reserves: -45_000, lines: [] }], note: '' },
    } as unknown as CompanyAccountsResponse;
    const html = draw('CompanyRestated', 'RestatedCard', { view });
    expect(text(html)).toContain('Restated');
    expect(text(html)).toContain('£96,000£95,550');
    expect(text(html)).toContain('£12,500.00£12,050.00');
    expect(text(html)).toContain('reserves down by £450.00');
    expect(text(html)).not.toContain('Current assets');
    expect(leaks(html)).toEqual([]);
    expect(draw('CompanyRestated', 'RestatedCard', { view: { ...view, comparative: { ...view.comparative, restated: undefined } } })).toBe('');
  });

  it('hides the amounts in what a check says is wrong', () => {
    const checkLine = mod.CompanyChecks!.checkLine as (c: unknown) => ReactNode;
    for (const c of [{ kind: 'link-invalid', problem: 'The rows add up to £1,200.00, not £1,250.00.' }, { kind: 'journal-invalid', date: '2026-01-02', memo: 'Pay of £2,000.00', problem: 'Its lines add up to £5.00.' }, { kind: 'coding-invalid', date: '2026-01-02', amount: -5, description: 'x', problem: 'The VAT (£9.00) is more than the amount (£5.00).' }]) {
      const html = renderToStaticMarkup(createElement('div', null, checkLine(c)));
      expect(leaks(html), c.kind).toEqual([]);
      expect(text(html)).toContain('£');
    }
  });
});

describe('dividends', () => {
  const reserves = (over: Partial<DividendView['reserves']> = {}): DividendView['reserves'] => ({ on: '2026-06-15', reserve: 10_732_378, committed: 0, tax: { estimated: 213_351, posted: 0 }, available: 10_519_027, after: 10_471_027, sufficient: true, notes: ['£2,133.51 is taken off for Corporation Tax.'], ...over });
  const dividend = (over: Partial<DividendView> = {}): DividendView => ({ id: 'div_0123456789ab', declaredOn: '2026-06-15', shareClass: 'Ordinary', sharesHeld: 100, ratePerShare: 4.8, totalAmount: 480, shareholders: [{ name: 'Jo Bloggs', shares: 60, amount: 288 }, { name: 'Sam Example', shares: 40, amount: 192 }], directorName: 'Jo Bloggs', interimOrFinal: 'interim', reserves: reserves(), paid: { amount: 480, on: '2026-06-15', by: [] }, ...over });
  const tab = (dividends: DividendView[], today: Partial<CompanyDividendsResponse['today']> = {}) => {
    const body: CompanyDividendsResponse = { company: { id: CO, name: 'Example Studio Ltd' }, dividends, availableToday: 0, today: { on: '2026-12-24', reserve: 11_505_860, unpaid: 0, tax: { estimated: 371_070, posted: 0 }, available: 11_134_790, notes: ['£3,710.70 is taken off for Corporation Tax.'], ...today } };
    return draw('CompanyDividends', 'DividendsTab', { companyId: CO }, [[['company-dividends', CO], body], [['company-coding', CO, 'all'], { rows: [], journals: [] }]]);
  };

  it('shows pence as pounds, and hides every one of them in privacy mode', () => {
    const html = tab([dividend(), dividend({ id: 'div_0123456789ac', reserves: reserves({ sufficient: false, after: -4_050_830, warning: 'The books show only £109,491.70 available, £40,508.30 less than this dividend.' }), paid: { amount: 100 } })]);
    expect(text(html)).toContain('£111,347.90');
    expect(text(html)).toContain('£3,710.70');
    expect(text(html)).toContain('Covered by reserves');
    expect(text(html)).toContain('may be unlawful');
    expect(text(html)).toContain('£100.00 paid so far, £380.00 left');
    expect(leaks(html)).toEqual([]);
    expect(unnamed(html)).toEqual([]);
  });

  it('never says there is enough while the tax is not known', () => {
    const html = tab([], { tax: { estimated: 0, posted: 0, unknown: 'The tax cannot be worked out here.' }, notes: ['The tax cannot be worked out here. Post the tax.'] });
    expect(text(html)).toContain('Not known');
    expect(text(html)).toContain('before Corporation Tax, which is not known');
    expect(html).toContain('bg-warn-soft');
  });

  it('tells what the books show from what they cannot settle', () => {
    const lawful = mod.CompanyDividends!.lawful as (r: unknown) => string;
    expect(lawful(reserves())).toBe('covered');
    expect(lawful(reserves({ sufficient: false, after: -1 }))).toBe('beyond');
    // Maybe the same money taken off twice, or the tax not known: not said to be unlawful.
    expect(lawful(reserves({ sufficient: false, after: -100, unmatched: { amount: 100, payments: [] } }))).toBe('unsettled');
    expect(lawful(reserves({ sufficient: false, after: 100, tax: { estimated: 0, posted: 0, unknown: 'x' } }))).toBe('unsettled');
  });

  it('offers the company’s payments and journals coded to dividends, never a row of yours', () => {
    const payments = mod.CompanyDividends!.dividendPayments as (c: unknown) => { id: string; amount: number }[];
    const row = (id: string, side: string, books: unknown, amount = -480) => ({ id, side, date: '2026-06-15', amount, description: 'x', books });
    const coding = {
      rows: [row('a', 'company', { ledger: 'dividends' }), row('b', 'paid-for', { ledger: 'dividends' }), row('c', 'company', { lines: [{ ledger: 'dividends', amount: -300.1 }, { ledger: 'sundry', amount: -179.9 }] }), row('d', 'company', { ledger: 'turnover' }), row('e', 'company', { ledger: 'dividends' }, 480)],
      journals: [{ id: 'j', date: '2026-07-01', memo: 'm', lines: [{ ledger: 'dividends', amount: 50 }, { ledger: 'directors-loan', amount: -50 }] }],
    } as unknown as CompanyCodingResponse;
    expect(payments(coding).map((p) => [p.id, p.amount])).toEqual([['j', 50], ['a', 480], ['c', 300.1]]);
  });

  it('shows the papers in a frame that can run nothing', async () => {
    const source = await readFile(new URL('../src/web/components/CompanyDividends.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/srcDoc=\{q\.data\} sandbox="allow-same-origin allow-modals"/);
    expect(source).not.toContain('allow-scripts');
    expect(source).not.toContain('dangerouslySetInnerHTML');
  });

  const holder = (shares: number | undefined) => ({ name: 'x', shares });
  type Draft = Parameters<typeof dividendSums>[0] & { holders: { name: string; shares: number | undefined }[]; note: string };
  const draftOf = (d: DividendView) => (mod.CompanyDividends!.draftOf as (d: DividendView, last?: DividendView) => Draft)(d);
  /** What saving the form sends, once it is opened on a dividend and changed. */
  const saved = (d: DividendView, change: Partial<Draft>) => {
    const f = { ...draftOf(d), ...change };
    return (mod.CompanyDividends!.dividendInput as (f: Draft, s: unknown) => CompanyDividendInput)(f, dividendSums(f, f.holders, d));
  };

  it('never moves the rate declared, or a shareholder’s part, when only a note, a date or a payment is changed', () => {
    const d = dividend({ ratePerShare: 0.015, sharesHeld: 333, totalAmount: 5, shareholders: [{ name: 'Jo Bloggs', shares: 333, amount: 5 }], note: 'As it was' });
    const now = saved(d, { note: 'Only this is new' });
    expect(now.ratePerShare).toBe(0.015);
    expect(now).toMatchObject({ sharesHeld: 333, totalAmount: 5, shareholders: d.shareholders, note: 'Only this is new' });
    expect(saved(d, { paidOn: '2026-06-20', payments: ['tx_0123456789abcdef'] } as Partial<Draft>)).toMatchObject({ ratePerShare: 0.015, paidOn: '2026-06-20', transactionIds: ['tx_0123456789abcdef'] });
    // It opens on the rate, which is how it was given; one given in all opens on its total.
    expect(draftOf(d)).toMatchObject({ by: 'rate', figure: 0.015 });
    expect(draftOf(dividend({ ratePerShare: 33.3333333, sharesHeld: 3, totalAmount: 100, shareholders: [1, 2, 3].map(() => ({ name: 'x', shares: 1, amount: 33.33 })) }))).toMatchObject({ by: 'total', figure: 100 });
    // Looking at it the other way changes nothing either.
    expect(saved(d, { by: 'total', figure: 5 }).ratePerShare).toBe(0.015);
  });

  it('works the sums out again once the figure or a holding is changed', () => {
    const d = dividend({ ratePerShare: 0.015, sharesHeld: 333, totalAmount: 5, shareholders: [{ name: 'Jo Bloggs', shares: 333, amount: 5 }] });
    expect(saved(d, { holders: [holder(666)] })).toMatchObject({ ratePerShare: 0.015, sharesHeld: 666, totalAmount: 9.99 });
    expect(saved(d, { figure: 0.02 })).toMatchObject({ ratePerShare: 0.02, totalAmount: 6.66 });
    expect(saved(d, { by: 'total', figure: 6 })).toMatchObject({ ratePerShare: 0.018018, totalAmount: 6 });
    expect(saved(d, { holders: [holder(333), holder(333)] })).toMatchObject({ sharesHeld: 666, totalAmount: 10 });
  });

  it('gives back any dividend it could have recorded exactly as it was', () => {
    fc.assert(
      fc.property(fc.constantFrom('rate' as const, 'total' as const), fc.integer({ min: 1, max: 9_999_999 }), fc.array(fc.integer({ min: 1, max: 5_000 }), { minLength: 1, maxLength: 5 }), (by, n, shares) => {
        const s = splitDividend({ by, figure: by === 'rate' ? n / 10_000 : n / 100 }, shares.map(holder))!;
        const { amounts, ...sums } = s;
        const d = dividend({ ...sums, shareholders: shares.map((x, i) => ({ name: 'x', shares: x, amount: amounts[i]! })) });
        expect(saved(d, { note: 'n' })).toMatchObject({ ...sums, shareholders: d.shareholders });
        for (const other of ['rate', 'total'] as const) expect(saved(d, { by: other, figure: other === 'rate' ? s.ratePerShare : s.totalAmount })).toMatchObject(sums);
        expect(['rate', 'total']).toContain(givenBy(d));
      }),
    );
  });

  it('shares a total to the penny, and works the rate back from it', () => {
    expect(splitDividend({ by: 'total', figure: 100 }, [holder(1), holder(1), holder(1)])).toEqual({ ratePerShare: 33.3333333, sharesHeld: 3, totalAmount: 100, amounts: [33.33, 33.34, 33.33] });
    expect(splitDividend({ by: 'rate', figure: 4.8 }, [holder(60), holder(40)])).toEqual({ ratePerShare: 4.8, sharesHeld: 100, totalAmount: 480, amounts: [288, 192] });
    for (const holders of [[], [holder(undefined)], [holder(0)], [holder(1), holder(undefined)]]) expect(splitDividend({ by: 'total', figure: 100 }, holders)).toBeUndefined();
    expect(splitDividend({ by: 'total', figure: undefined }, [holder(1)])).toBeUndefined();
  });

  it('rounds a rate on the shares once, from the figure as typed', () => {
    const byRate = (figure: number, ...shares: number[]) => splitDividend({ by: 'rate', figure }, shares.map(holder))!;
    // Just under half a penny is not half a penny, however near.
    expect.soft(byRate(0.0149999999, 1)).toMatchObject({ totalAmount: 0.01, amounts: [0.01] });
    expect.soft(byRate(0.0049999999, 1)).toMatchObject({ totalAmount: 0, amounts: [0] });
    expect.soft(byRate(0.0149999999, 1, 1, 1)).toMatchObject({ totalAmount: 0.03, amounts: [0.01, 0.01, 0.01] });
    expect.soft(byRate(0.00000149999999, 10_000)).toMatchObject({ totalAmount: 0.01 });
    // Exactly half goes up, though its double may be a little under.
    for (const [figure, shares, total] of [[0.005, 1, 0.01], [0.015, 1, 0.02], [1.005, 1, 1.01], [0.015, 333, 5], [1.005, 3, 3.02], [0.01, 0.5, 0.01], [1e-8, 500_000, 0.01], [0.0150000001, 1, 0.02]] as const) {
      expect.soft(byRate(figure, shares).totalAmount, `${figure} on ${shares}`).toBe(total);
    }
  });

  it('takes any number for a rate or a holding, however large or small', () => {
    const byRate = (figure: number, ...shares: number[]) => splitDividend({ by: 'rate', figure }, shares.map(holder));
    expect.soft(byRate(Infinity, 1)).toEqual({ ratePerShare: Infinity, sharesHeld: 1, totalAmount: Infinity, amounts: [Infinity] });
    expect.soft(byRate(0.015, Infinity)).toEqual({ ratePerShare: 0.015, sharesHeld: Infinity, totalAmount: Infinity, amounts: [Infinity] });
    expect.soft(byRate(1, 1, Infinity)).toMatchObject({ totalAmount: Infinity, amounts: [1, Infinity] });
    for (const none of [-Infinity, NaN]) {
      expect.soft(byRate(none, 1), `a rate of ${none}`).toBeUndefined();
      expect.soft(byRate(1, none), `${none} shares`).toBeUndefined();
    }
    // Numbers written with an exponent: 5e-324 is the smallest there is, and 1e308 near the largest.
    for (const [figure, shares, total] of [[5e-324, 1, 0], [1e-12, 1, 0], [1e-7, 50_000, 0.01], [1.5e-7, 1_000_000, 0.15], [1e22, 1, 1e22], [1e22, 1e-6, 1e16], [1e-7, 1e22, 1e15], [1e308, 1, Infinity]] as const) {
      expect.soft(byRate(figure, shares)?.totalAmount, `${figure} on ${shares}`).toBe(total);
    }
  });

  it('gives the nearest penny for any rate and shares, half a penny up', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 ** 11 }), fc.integer({ min: 1, max: 100_000 }), (tenBillionths, shares) => {
        // The rate in units of 10⁻¹⁰ of a pound: a penny is 10⁸ of them.
        const pence = (BigInt(tenBillionths) * BigInt(shares) + 50_000_000n) / 100_000_000n;
        expect(toMinor(splitDividend({ by: 'rate', figure: Number(`${tenBillionths}e-10`) }, [holder(shares)])!.totalAmount)).toBe(Number(pence));
      }),
    );
  });

  it('shares a total over any number of shares at a rate the books accept', () => {
    // £10,000 on 3,000,000 shares: a rate cut at seven places, £0.0033333, comes to £9,999.90.
    for (const [figure, shares] of [[10_000, [3_000_000]], [10_000, [600_000, 300_000]], [250_000, [70_000_000, 20_000_000, 1]]] as const) {
      const { amounts, ...sums } = splitDividend({ by: 'total', figure }, shares.map(holder))!;
      const d = dividend({ ...sums, shareholders: shares.map((n, i) => ({ name: 'x', shares: n, amount: amounts[i]! })) });
      expect(d.totalAmount).toBe(figure);
      if (amounts.every((a) => a > 0)) expect(dividendProblems(d, { incorporatedOn: '2025-01-01' })).toEqual([]);
      // It opens again on its total, and saves as it was.
      expect(draftOf(d)).toMatchObject({ by: 'total', figure });
      expect(saved(d, { note: 'n' })).toMatchObject(sums);
    }
    // A rate that is near enough at seven places is no longer than that.
    expect(splitDividend({ by: 'total', figure: 100 }, [holder(30_000)])!.ratePerShare).toBe(0.0033333);
  });

  /** Totals whose rate needs more than seven places, or a last place no plain rounding gives. */
  const LONG_RATES = [[0.01, [1_000_000]], [10_000, [3_000_000]], [10_000, [300_000_000]], [10_000, [450, 299_999_101, 450]], [0.03, [1_000_000, 1_000_000, 1_000_000]], [99_999_999.99, [1, 999_999_999]], [0.01, [9_000_000_000]]] as const;
  const recorded = (figure: number, shares: readonly number[]) => {
    const { amounts, ...sums } = splitDividend({ by: 'total', figure }, shares.map(holder))!;
    return dividend({ ...sums, shareholders: shares.map((n, i) => ({ name: 'x', shares: n, amount: amounts[i]! })) });
  };

  it('never gives a rate the books refuse, however the shares are split', () => {
    for (const [figure, shares] of LONG_RATES) {
      const d = recorded(figure, shares);
      expect.soft(dividendProblems(d, { incorporatedOn: '2025-01-01' }), `${figure} on ${shares.join()}`).toEqual([]);
      expect.soft(draftOf(d), `${figure} on ${shares.join()}`).toMatchObject({ by: 'total', figure });
    }
  });

  it('works a total out again from its own rate, when one holder has all the shares', () => {
    for (const [figure, shares] of LONG_RATES) {
      if (shares.length > 1) continue;
      const { ratePerShare } = recorded(figure, shares);
      expect.soft(splitDividend({ by: 'rate', figure: ratePerShare }, shares.map(holder)), `${figure} on ${shares.join()}`).toMatchObject({ ratePerShare, totalAmount: figure });
    }
  });

  it('changes nothing of a dividend when it is only looked at the other way', () => {
    const { switchTo, draftSums } = mod.CompanyDividends as { switchTo: (f: Draft, by: 'rate' | 'total', s: unknown) => Draft; draftSums: (f: Draft, d?: DividendView) => ReturnType<typeof splitDividend> };
    for (const [figure, shares] of [...LONG_RATES, [100, [10_000, 10_000, 10_000]]] as const) {
      const f = { ...draftOf(dividend()), by: 'total' as const, figure, holders: shares.map(holder) };
      const sums = draftSums(f)!;
      const byRate = switchTo(f, 'rate', sums);
      expect(byRate).toMatchObject({ by: 'rate', figure: sums.ratePerShare });
      expect(draftSums(byRate)).toEqual(sums);
      const back = switchTo(byRate, 'total', draftSums(byRate));
      expect(back).toMatchObject({ by: 'total', figure });
      expect(draftSums(back)).toEqual(sums);
      // A holding changed after that is worked out at the whole rate, not one cut short.
      expect(draftSums({ ...byRate, holders: [holder(shares[0] * 2)] })!.ratePerShare).toBe(sums.ratePerShare);
    }
    // A dividend being changed goes back to what was recorded, whatever was looked at in between.
    const d = dividend({ ratePerShare: 0.015, sharesHeld: 333, totalAmount: 5, shareholders: [{ name: 'x', shares: 333, amount: 5 }] });
    const edited = { ...draftOf(d), figure: 0.02 };
    const there = switchTo(edited, 'total', draftSums(edited, d));
    expect(draftSums({ ...there, figure: 5 }, d)).toMatchObject({ ratePerShare: 0.015, totalAmount: 5 });
  });

  it('shows a very small rate in its field in full, never as 1e-8', () => {
    expect(renderToStaticMarkup(createElement(mod.ui!.NumberInput as Any, { value: 1e-8, onValue: () => undefined }))).toContain('value="0.00000001"');
  });

  it('always makes a dividend the books accept: parts that add up, each at the rate', () => {
    fc.assert(
      fc.property(fc.constantFrom('rate' as const, 'total' as const), fc.integer({ min: 1, max: 50_000_00 }), fc.array(fc.oneof(fc.integer({ min: 1, max: 5_000 }), fc.integer({ min: 1, max: 100_000_000 })), { minLength: 1, maxLength: 6 }), (by, pence, shares) => {
        const s = splitDividend({ by, figure: pence / 100 }, shares.map(holder))!;
        expect(s.amounts.reduce((n, a) => n + toMinor(a), 0)).toBe(toMinor(s.totalAmount));
        // A holder of too little for a penny has none, which the record refuses in its own words.
        if (s.amounts.some((a) => a === 0)) return;
        const problems = dividendProblems({ declaredOn: '2026-06-15', shareClass: 'Ordinary', sharesHeld: s.sharesHeld, ratePerShare: s.ratePerShare, totalAmount: s.totalAmount, shareholders: shares.map((n, i) => ({ name: 'x', shares: n, amount: s.amounts[i]! })), directorName: 'x', interimOrFinal: 'interim' }, { incorporatedOn: '2025-01-01' });
        expect(problems).toEqual([]);
      }),
    );
  });
});

describe('salary or dividend', () => {
  const input: SalaryDividendInput = { companyProfitBeforeSalary: 80_000, taxYear: '2026/27', directorSalary: 9_000, otherPersonalIncome: 4_000, scottish: false, employmentAllowanceEligible: true, employerPensionContribution: 0, associatedCompanies: 0, studentLoanPlan: 'plan2' };
  const model = (over: Partial<SalaryDividendInput> = {}) => {
    const m = salaryDividendModel({ ...input, ...over });
    if ('problem' in m) throw new Error(m.problem);
    return m;
  };

  it('starts empty, says it reads nothing of yours, and asks for no slider', () => {
    const html = draw('CompanySalaryModel', 'SalaryModelCard', { companyId: CO });
    expect(text(html)).toContain('Uses only the figures you type here — never reads your personal records. Arithmetic on tax rules, not financial or tax advice.');
    expect(text(html)).toContain('Type a profit to compare');
    expect(html).not.toMatch(/<input[^>]*inputMode="decimal"[^>]*value="[^"]+"/);
    expect(html).not.toContain('type="range"');
    for (const year of ['2024/25', '2025/26', '2026/27', '2027/28']) expect(text(html)).toContain(year);
    expect(unnamed(html)).toEqual([]);
    expect(leaks(html)).toEqual([]);
  });

  it('sends what was typed and nothing more', () => {
    const modelInput = mod.CompanySalaryModel!.modelInput as (t: unknown) => SalaryDividendInput | undefined;
    const typed = { taxYear: '2026/27', profit: 80_000, salary: undefined, dividend: undefined, other: undefined, pension: undefined, associated: undefined, loan: '', scottish: false, allowance: false };
    expect(modelInput(typed)).toEqual({ companyProfitBeforeSalary: 80_000, taxYear: '2026/27', directorSalary: 0, otherPersonalIncome: 0, scottish: false, employmentAllowanceEligible: false, employerPensionContribution: 0, associatedCompanies: 0 });
    expect(modelInput({ ...typed, associated: 2, salary: 9_000.5 })).toMatchObject({ associatedCompanies: 2, directorSalary: 9_000.5 });
    // Drawing nothing is not the same as drawing all there is.
    expect(modelInput({ ...typed, dividend: 0 })).toHaveProperty('dividendDrawn', 0);
    expect(modelInput({ ...typed, profit: undefined })).toBeUndefined();
  });

  it('says what is out of range beside its field, and asks nothing of the server until it is right', () => {
    const modelInput = mod.CompanySalaryModel!.modelInput as (t: unknown) => SalaryDividendInput | undefined;
    const problems = mod.CompanySalaryModel!.typedProblems as (t: unknown) => Record<string, string>;
    const typed = { taxYear: '2026/27', profit: 80_000, salary: undefined, dividend: undefined, other: undefined, pension: undefined, associated: undefined, loan: '', scottish: false, allowance: false };
    for (const field of ['profit', 'salary', 'dividend', 'other', 'pension'])
      for (const n of [-1, -0.01, 100_000_000.01, 1e15]) {
        expect(problems({ ...typed, [field]: n }), `${field} ${n}`).toEqual({ [field]: 'An amount from £0 to £100,000,000.' });
        expect(modelInput({ ...typed, [field]: n })).toBeUndefined();
      }
    for (const n of [-1, 1.5, 100]) expect(problems({ ...typed, associated: n })).toEqual({ associated: 'A whole number from 0 to 99.' });
    expect(problems(typed)).toEqual({});
    // Whatever it lets through, the server takes.
    fc.assert(
      fc.property(fc.record({ profit: fc.integer({ min: 1, max: 100_000_000 }), salary: fc.option(fc.double({ min: 0, max: 100_000_000, noNaN: true }), { nil: undefined }), associated: fc.option(fc.integer({ min: 0, max: 99 }), { nil: undefined }) }), (t) => {
        expect(problems({ ...typed, ...t })).toEqual({});
        expect(SalaryDividendInputSchema.safeParse(modelInput({ ...typed, ...t })).success).toBe(true);
      }),
    );
  });

  it('is told of a refusal at once: only what may pass is asked again', () => {
    const worth = mod.api!.worthRetrying as (n: number, e: unknown) => boolean;
    for (const status of [400, 401, 403, 404, 409, 422]) expect(worth(0, { status }), String(status)).toBe(false);
    for (const status of [0, 500, 503]) expect([worth(0, { status }), worth(1, { status }), worth(2, { status })]).toEqual([true, true, false]);
  });

  it('hides every figure in privacy mode, and with them which salary is best', () => {
    const drawn = () => draw('CompanySalaryModel', 'SalaryResults', { m: model(), typed: true });
    const open = drawn();
    expect(text(open)).toContain('Keeps the most');
    expect(text(open)).toContain('Your salary');
    expect(leaks(open)).toEqual([]);
    privacy = 'on';
    expect(text(drawn())).not.toContain('Keeps the most');
    expect(leaks(drawn())).toEqual([]);
    // Its rate would say how much too.
    expect(pieces(drawn()).filter((p) => !p.hidden && /^\d+\.\d$|^\d[\d.]*%$/.test(p.text.trim()))).toEqual([]);
  });

  it('calls the best the one that leaves the least to tax and loan repayments, whatever is drawn', () => {
    const bestRow = mod.CompanySalaryModel!.bestRow as (r: readonly SalaryDividendRow[]) => SalaryDividendRow | undefined;
    fc.assert(
      fc.property(fc.integer({ min: 20_000, max: 300_000 }), fc.option(fc.integer({ min: 0, max: 20_000 }), { nil: undefined }), (companyProfitBeforeSalary, dividendDrawn) => {
        const rows = model({ companyProfitBeforeSalary, ...(dividendDrawn === undefined ? {} : { dividendDrawn }) }).comparison;
        const lost = (r: SalaryDividendRow) => toMinor(r.totalTax) + toMinor(r.studentLoan);
        expect(lost(bestRow(rows)!)).toBe(Math.min(...rows.filter((r) => !r.loss).map(lost)));
      }),
      { numRuns: 40 },
    );
    expect(bestRow(model({ companyProfitBeforeSalary: 100, directorSalary: 9_000 }).comparison)?.salary).toBe(0);
  });
});

describe('questions about a company', () => {
  const answer = (over: Partial<AskAnswer> = {}): AskAnswer => ({ answer: 'It owes the director £250.00.', figures: [{ label: 'Owed', value: '£250.00', step: 2, computed: true, href: `/company/${CO}/accounts` }, { label: 'A guess', value: '£99.99', step: null, computed: false }], confidence: 'low', caveats: ['One figure is not in what the app gave the model (£99.99): worked out by the model itself, so check it.', 'Two rows are not coded yet.'], cannotAnswer: false, ...over });

  it('says where each figure is from, warns of one the model made up, and hides the amounts', () => {
    const html = draw('CompanyAskTab', 'CompanyAnswer', { a: answer() });
    expect(text(html)).toMatch(/Owed: £250\.00Computed.*A guess: £99\.99Model’s own/);
    const warning = html.slice(html.indexOf('bg-warn-soft'));
    expect(text(html)).toContain('Check this answer');
    expect(warning).toContain('worked out by the model itself');
    expect(leaks(html)).toEqual([]);
  });

  const model = { id: 'inference:fast-chat', engine: 'inference', model: 'fast-chat', thinking: true };
  const listOf = (over: Partial<CompanyAskListResponse> = {}): CompanyAskListResponse => ({ company: { id: CO, name: 'Example Studio Ltd' }, conversations: [], models: [{ id: 'local-thinking', label: 'Local model, thinking (slower, better)', engine: 'inference', locality: 'local', destination: 'this machine', available: true }], defaultModel: model, maxToolCalls: 8, busy: 0, retentionDays: 90, ...over });
  const page = (list: CompanyAskListResponse, conversation?: unknown) => draw('CompanyAskTab', 'CompanyAskTab', { companyId: CO, companyName: 'Example Studio Ltd' }, [[['company-ask', CO], list], ...(conversation ? [[['company-ask', CO, 'cconv_a'], conversation] as [unknown[], unknown]] : [])], conversation ? `/company/${CO}/ask#cconv_a` : '/');

  it('hides the whole of what was asked and said in privacy mode, not only what looks like money', () => {
    // Every word that is about the company, with amounts no pattern would find.
    const secret = (what: string) => `Zanzibar ${what} of 48,000 and 1234`;
    const turn = (over: Partial<AskTurn>): AskTurn => ({ id: 't', question: secret('question'), askedAt: '2026-12-24T07:00:00Z', status: 'answered', model, defaults: {}, steps: [{ n: 1, tool: 'x', why: secret('why'), summary: secret('summary'), href: `/company/${CO}/accounts` }, { n: 2, tool: 'x', why: secret('why'), error: secret('failure') }], sessions: [], promptVersion: 'x', ...over }) as AskTurn;
    const said: AskAnswer = { answer: secret('answer'), figures: [{ label: secret('label'), value: '48,000', step: null, computed: false }], confidence: 'low', caveats: [`One figure is not in what the app gave the model (${secret('guess')}).`, secret('caveat')], cannotAnswer: false };
    const conversation = { id: 'cconv_a', companyId: CO, title: secret('title'), createdAt: '2026-12-24T07:00:00Z', updatedAt: '2026-12-24T07:00:00Z', turns: [turn({ answer: said }), turn({ id: 't2', status: 'failed', error: secret('error') }), turn({ id: 't3', status: 'running', live: { phase: 'looking', text: secret('live') } as AskTurn['live'] }), turn({ id: 't4', fellBack: secret('reason'), answer: said })] };
    const shown = page(listOf(), conversation);
    expect(text(shown).match(/Zanzibar/g)!.length).toBeGreaterThan(12);
    const listed = page(listOf({ conversations: [{ id: 'cconv_a', title: secret('title'), createdAt: '2026-12-24T07:00:00Z', updatedAt: '2026-12-24T07:00:00Z', turns: 1, status: 'answered', lastAnswer: secret('answer') }] }));
    expect(text(listed)).toContain('Zanzibar title');
    for (const html of [shown, listed]) {
      expect(readable(html)).not.toMatch(/Zanzibar|48,000|1234/);
      // What it can see, and who answers, are about no one: they stay.
      expect(readable(html)).toContain('Asks only about this company’s books');
      expect(readable(html)).toContain('Local model');
      for (const t of html.matchAll(/<textarea\b[^>]*>/g)) expect(t[0]).toMatch(/class="[^"]*\bsensitive\b/);
    }
  });

  it('tells every link among its words apart by more than its colour', () => {
    const html = page(listOf({ models: [{ id: 'local-thinking', label: 'Local model', engine: 'inference', locality: 'local', destination: 'this machine', available: false, why: 'It is not answering.' }] }));
    expect(text(html)).toContain('cannot answer now: It is not answering.');
    expect(html).toMatch(/<a [^>]*href="\/settings#extraction"/);
    expect(plainLinks(html)).toEqual([]);
    expect(plainLinks(draw('CompanyAskTab', 'CompanyAnswer', { a: answer() }))).toEqual([]);
  });

  it('does not say the books go to a provider that may not be asked', () => {
    const cloud = { id: 'example-cloud:m', label: 'Example Cloud', engine: 'example-cloud', locality: 'external' as const, destination: 'Example Cloud', available: false, why: 'Not allowed for personal data.' };
    const html = page(listOf({ models: [cloud], defaultModel: { ...model, id: cloud.id, engine: 'example-cloud', model: 'm' } }));
    expect(text(html)).toContain('would go to Example Cloud');
    expect(text(html)).not.toContain('books goes to');
    expect(text(page(listOf({ models: [{ ...cloud, available: true }], defaultModel: { ...model, id: cloud.id, engine: 'example-cloud', model: 'm' } })))).toContain('books goes to Example Cloud');
  });

  it('stops reading a conversation again once it is over, not there, or could not be read', async () => {
    const pollFor = mod.CompanyAskTab!.pollFor as (c: unknown, e: unknown) => number | false;
    const under = (status: string) => ({ turns: [{ status: 'answered' }, { status }] });
    expect(pollFor(undefined, null)).toBe(2000);
    expect(pollFor(under('running'), null)).toBe(2000);
    expect(pollFor(under('answered'), null)).toBe(false);
    for (const c of [undefined, under('running')]) expect(pollFor(c, { status: 404 })).toBe(false);
    const source = await readFile(new URL('../src/web/components/CompanyAskTab.tsx', import.meta.url), 'utf8');
    expect(source).toContain('refetchInterval: pollFor');
    // Hiding it may fail, and then it says so.
    expect(source).toMatch(/method: 'DELETE' \}\), \{\s*onSuccess:[^\n]*\n\s*onError: \(e\) => toast\(/);
  });

  it('warns of nothing when every figure is the app’s', () => {
    const html = draw('CompanyAskTab', 'CompanyAnswer', { a: answer({ figures: [answer().figures[0]!], caveats: ['Two rows are not coded yet.'] }) });
    expect(text(html)).not.toContain('Check this answer');
    expect(text(html)).toContain('Two rows are not coded yet.');
  });

  it('says what it can see, lists this company’s questions alone, and calls no route of Ask’s', async () => {
    const list: CompanyAskListResponse = { company: { id: CO, name: 'Example Studio Ltd' }, conversations: [{ id: 'cconv_a', title: 'Do I owe it £500.00?', createdAt: '2026-12-24T07:00:00Z', updatedAt: '2026-12-24T07:00:00Z', turns: 1, status: 'answered', lastAnswer: 'It owes you £250.00.' }], models: [{ id: 'local-thinking', label: 'Local model, thinking (slower, better)', engine: 'inference', locality: 'local', destination: 'this machine', available: true }], defaultModel: { id: 'inference:fast-chat', engine: 'inference', model: 'fast-chat', thinking: true }, maxToolCalls: 8, busy: 0, retentionDays: 90 };
    const html = draw('CompanyAskTab', 'CompanyAskTab', { companyId: CO, companyName: 'Example Studio Ltd' }, [[['company-ask', CO], list]]);
    expect(text(html)).toContain('Asks only about this company’s books — personal accounts and other companies are never visible here.');
    expect(text(html)).toContain('Local model, thinking (from Settings)');
    expect(leaks(html)).toEqual([]);
    expect(unnamed(html)).toEqual([]);
    // Another company's list still on its way is not this one's.
    expect(text(draw('CompanyAskTab', 'CompanyAskTab', { companyId: 'example-kiln', companyName: 'Example Kiln Ltd' }, [[['company-ask', 'example-kiln'], list]]))).not.toContain('£500.00');
    const source = await readFile(new URL('../src/web/components/CompanyAskTab.tsx', import.meta.url), 'utf8');
    const routes = [...source.matchAll(/[`'"](\/(?:api\/)?[a-z-]+\/?[^`'"]*)[`'"]/g)].map((m) => m[1]!).filter((r) => /^\/(ask|company-books)/.test(r));
    expect(routes.length).toBeGreaterThan(3);
    for (const r of routes) expect(r).toMatch(/^\/company-books\/\$\{companyId\}\/ask/);
  });
});
