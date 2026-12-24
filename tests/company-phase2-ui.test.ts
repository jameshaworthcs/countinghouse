// The company pages' second phase on the page (src/web/components/Company*.tsx), rendered to markup as the
// browser first draws them: what each says, what it leaves readable in privacy mode, and the sums and
// shapes its forms send. Every company, name and figure here is invented.

import { readdir, readFile } from 'node:fs/promises';
import fc from 'fast-check';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import type { CompanyAccountsResponse, CompanyAskListResponse, CompanyCodingResponse, CompanyDividendsResponse, CompanyFilingResponse, DividendView, FiledVatChange, IxbrlReadiness, SalaryDividendRow, VatFlatRateView } from '../src/shared/api';
import type { AskAnswer } from '../src/shared/ask';
import { dividendProblems } from '../src/shared/company-books';
import { toMinor } from '../src/shared/money';
import type { SalaryDividendInput, VatSchemeChange } from '../src/shared/schema';
import { salaryDividendModel } from '../src/server/analytics/director-pack';
import { splitDividend } from '../src/web/lib/dividend';
import { figureParts } from '../src/web/lib/privacy';

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;
const mod: Record<string, Record<string, unknown>> = {};
let privacy = 'off';

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'finance.privacy' ? privacy : null), setItem: () => undefined });
  const names = ['CompanyIxbrl', 'CompanyVatScheme', 'CompanyDividends', 'CompanySalaryModel', 'CompanyAskTab', 'CompanyRestated', 'CompanyLedger', 'CompanyChecks'];
  await Promise.all([...names.map(async (n) => (mod[n] = await web(`components/${n}.tsx`))), (async () => (mod.prefs = await web('lib/prefs.tsx')))()]);
});
beforeEach(() => {
  privacy = 'off';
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

describe('the company page', () => {
  it('fetches each tab when it is opened: only the Overview comes with the page', async () => {
    const page = await readFile(new URL('../src/web/pages/Company.tsx', import.meta.url), 'utf8');
    for (const tab of ['CompanyLedger', 'CompanyAccounts', 'CompanyFiling', 'CompanyVat', 'CompanyTax', 'CompanyDividends', 'CompanyAskTab', 'CompanySettings', 'CompanyFilings']) {
      expect(page, tab).toMatch(new RegExp(`lazy\\(\\(\\) => import\\('../components/${tab}'\\)`));
      expect(page, tab).not.toMatch(new RegExp(`^import [^\\n]*components/${tab}'`, 'm'));
    }
    expect(page).toContain('<Suspense');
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

  it('takes back what was being confirmed as soon as the form is edited', async () => {
    const source = await readFile(new URL('../src/web/components/CompanyVatScheme.tsx', import.meta.url), 'utf8');
    // One way in to the rows, and it drops the refusal first.
    expect(source).toMatch(/const setRows = [^]*?if \(save\.error\) save\.reset\(\);\s*setRowsState\(f\);/);
    expect(source.match(/setRowsState\(/g)).toHaveLength(1);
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
  it('shares a total to the penny, and works the rate back from it', () => {
    expect(splitDividend({ by: 'total', figure: 100 }, [holder(1), holder(1), holder(1)])).toEqual({ ratePerShare: 33.3333333, sharesHeld: 3, totalAmount: 100, amounts: [33.33, 33.34, 33.33] });
    expect(splitDividend({ by: 'rate', figure: 4.8 }, [holder(60), holder(40)])).toEqual({ ratePerShare: 4.8, sharesHeld: 100, totalAmount: 480, amounts: [288, 192] });
    for (const holders of [[], [holder(undefined)], [holder(0)], [holder(1), holder(undefined)]]) expect(splitDividend({ by: 'total', figure: 100 }, holders)).toBeUndefined();
    expect(splitDividend({ by: 'total', figure: undefined }, [holder(1)])).toBeUndefined();
  });

  it('always makes a dividend the books accept: parts that add up, each at the rate', () => {
    fc.assert(
      fc.property(fc.constantFrom('rate' as const, 'total' as const), fc.integer({ min: 1, max: 50_000_00 }), fc.array(fc.integer({ min: 1, max: 5_000 }), { minLength: 1, maxLength: 6 }), (by, pence, shares) => {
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
    // Drawing nothing is not the same as drawing all there is.
    expect(modelInput({ ...typed, dividend: 0 })).toHaveProperty('dividendDrawn', 0);
    expect(modelInput({ ...typed, profit: undefined })).toBeUndefined();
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
