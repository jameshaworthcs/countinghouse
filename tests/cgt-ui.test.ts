// The Tax year page's Capital gains tab (src/web/components/CgtPanel.tsx, components/cgt) and the return's SA108
// page, drawn as the browser first draws them from what the server really works out: every kind of record goes in
// through its form, every problem has its way out, and privacy mode leaves no amount, no number of shares and no
// day you dealt on to read. Every name, code and figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import { cgtHoldings, cgtView } from '../src/server/analytics/cgt';
import { selfAssessment } from '../src/server/analytics/selfassessment';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { CgtAdjustmentsResponse, CgtProblemView, CgtResponse, SelfAssessmentResponse, TaxReturnView } from '../src/shared/api';
import { ACCOUNT_TYPE_META } from '../src/shared/accounts';
import { CGT_PROBLEMS } from '../src/shared/cgt';
import { sumMoney } from '../src/shared/money';
import { CgtAdjustmentInputSchema, ResearchSchema, type Account, type AccountType, type CgtAdjustment, type HoldingsSnapshot, type Trade, type Transaction } from '../src/shared/schema';
import { isCgtAccount } from '../src/shared/trades';
import { parseTaxYear } from '../src/shared/uk';
import { actionsFor, PROBLEM_TITLES } from '../src/web/components/cgt/actions';
import { formInput, KIND_GROUPS, KINDS, OTHER, rateInput, startForm, taxable, type CgtKind, type Draft, type RecordDraft, type RecordForm } from '../src/web/components/cgt/kinds';

type Any = ComponentType<Record<string, unknown>>;

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, name: string, type: Account['type'] = 'gia', extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2023-04-06', createdAt: stamp, updatedAt: stamp, ...extra });
const ACCOUNTS = [acct('one', 'Example Broker'), acct('two', 'Example Broker Two', 'gia', { openedOn: '2025-04-06' }), acct('isa', 'Example ISA', 'stocks_isa')];
const WIDGETS = { isin: 'GB00EXAMPLE1', symbol: 'EXA', name: 'Example Widgets plc' };
const FUND = { isin: 'IE00EXAMPLE3', symbol: 'EXFD', name: 'Example World Fund' };
const ABROAD = { isin: 'US00EXAMPLE2', symbol: 'EXUS', name: 'Example Machines Inc' };
const MILLS = { isin: 'GB00EXAMPLM5', symbol: 'EXM', name: 'Example Mills plc' };
const SMITHY = { isin: 'GB00EXAMPLS2', symbol: 'EXSM', name: 'Example Smithy plc' };
const deal = (accountId: string, date: string, side: 'buy' | 'sell', units: number, cash: number, share: Partial<Trade> & { name: string }, extra: Partial<Trade> = {}, currency = 'GBP'): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount: side === 'buy' ? -cash : cash, currency, description: `${side} ${share.name}`, category: 'trade', trade: { side, units, ...share, ...extra }, source: {} });
const held = (accountId: string, date: string, holdings: HoldingsSnapshot['holdings']): HoldingsSnapshot => ({ id: `hld_${hex()}`, accountId, date, holdings, totalValue: sumMoney(holdings.map((h) => h.value)), source: {}, createdAt: stamp });
const holding = (share: { isin: string; name: string }, units: number, value: number): HoldingsSnapshot['holdings'][number] => ({ isin: share.isin, name: share.name, units, value, currency: 'GBP' });

/** What is typed into each kind's form: a name, its fields, and nothing else. */
const TYPED: Record<CgtKind, Partial<RecordForm>> = {
  opening_pool: { share: WIDGETS.isin, date: '2023-04-10', units: 137, cost: 913.4, note: 'From a certificate, £913.40 for 137' },
  account_transfer: { share: ABROAD.isin, date: '2026-02-02', units: 7, fromAccountId: 'one', toAccountId: 'two' },
  confirmed_holding: { share: ABROAD.isin, date: '2026-02-20', units: 7, accountId: 'two' },
  stock_split: { share: ABROAD.isin, date: '2025-05-01', ratioTo: 3, ratioFrom: 2 },
  manual_disposal: { share: OTHER, otherShare: 'Example Private Ltd', date: '2025-08-21', units: 11, proceeds: 2_517.3, fees: 23.1, cost: 419.2 },
  prior_loss: { taxYear: '2024/25', amount: 5_240.5 },
  notional_distribution: { share: FUND.isin, date: '2025-05-31', amount: 112.4 },
  excess_reportable_income: { share: FUND.isin, date: '2025-06-30', amount: 64.25 },
  share_exchange: { share: SMITHY.isin, date: '2025-10-01', newShare: OTHER, newOther: 'gb00examplg9', newOtherName: 'Example Forge plc', units: 87, cash: 4_013.6, newValue: 9_871.2 },
  demerger: { share: SMITHY.isin, date: '2025-08-04', newShare: OTHER, newOther: 'Example Anvils plc', units: 23, newValue: 611.8, keptValue: 12_407.3 },
  return_of_capital: { share: SMITHY.isin, date: '2025-07-02', amount: 217.35 },
  equalisation: { share: FUND.isin, date: '2023-06-30', amount: 21.15 },
  spouse_transfer_in: { share: SMITHY.isin, date: '2025-06-11', units: 31, cost: 702.45 },
  spouse_transfer_out: { share: SMITHY.isin, date: '2025-06-25', units: 19 },
};
const KIND_LIST = Object.keys(KINDS) as CgtKind[];

let dir: string;
let app: App;
let views: Record<'2024/25' | '2025/26' | '2026/27', CgtResponse>;
let empty: CgtResponse;
let records: CgtAdjustmentsResponse;
let ret: TaxReturnView;
const posted: [CgtKind, number, string][] = [];
const web = {} as Record<'CgtView' | 'Headlines' | 'DisposalsTable' | 'Matching' | 'PoolHistory' | 'RecordFields' | 'RecordError' | 'RecordsCard' | 'RateFields' | 'FormProblems' | 'TaxReturn' | 'TaxYear' | 'CgtText' | 'Prefs' | 'Data', Any>;
let askedYear: (text: string | null, now?: string) => string | null;
let parts: (text: string) => { text: string; own: boolean }[];

const call = (method: string, url: string, body?: unknown) => app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
  const module = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, Any>;
  const [panel, trace, working, forms, rate, form, text, back, page, prefs, data] = await Promise.all([module('components/CgtPanel.tsx'), module('components/cgt/Trace.tsx'), module('components/cgt/Working.tsx'), module('components/cgt/Records.tsx'), module('components/cgt/Rate.tsx'), module('components/cgt/form.tsx'), module('components/cgt/text.tsx'), module('components/TaxReturn.tsx'), module('pages/TaxYear.tsx'), module('lib/prefs.tsx'), module('lib/data.tsx')]);
  Object.assign(web, { CgtView: panel.CgtView, Headlines: working.Headlines, DisposalsTable: trace.DisposalsTable, Matching: trace.Matching, PoolHistory: trace.PoolHistory, RecordFields: forms.RecordFields, RecordError: forms.RecordError, RecordsCard: forms.RecordsCard, RateFields: rate.RateFields, FormProblems: form.FormProblems, CgtText: text.CgtText, TaxReturn: back.TaxReturn, TaxYear: page.default, Prefs: prefs.PrefsProvider, Data: data.DataProvider });
  askedYear = page.askedYear as unknown as typeof askedYear;
  parts = text.cgtParts as unknown as typeof parts;

  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-cgt-ui-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  const { store } = app.ctx;
  const view = (year: string) => cgtView(store, parseTaxYear(year)!, { basicBandLeft: 6_123.45, basis: 'estimate' }, NOW);
  empty = view('2026/27');
  await store.setAccounts(ACCOUNTS);
  await store.addCoverageConfirmations([
    { id: 'cov_000000000001', accountId: 'one', from: '2023-04-06', to: '2026-11-24', confirmedAt: stamp },
    // Nothing says what the second account did in February 2026, nor since October.
    { id: 'cov_000000000002', accountId: 'two', from: '2025-04-06', to: '2026-01-31', confirmedAt: stamp },
    { id: 'cov_000000000003', accountId: 'two', from: '2026-03-01', to: '2026-10-31', confirmedAt: stamp },
  ]);
  await store.addTransactions(
    [
      deal('one', '2023-05-02', 'buy', 1_013, 10_051.2, WIDGETS, { grossAmount: 10_001.2, tax: 50 }),
      deal('one', '2023-06-05', 'buy', 420.5, 18_732.4, FUND),
      deal('one', '2024-08-12', 'sell', 211, 7_988.05, WIDGETS, { grossAmount: 8_000, fee: 11.95 }),
      deal('one', '2024-12-10', 'sell', 257, 14_988.05, WIDGETS, { grossAmount: 15_000, fee: 11.95 }),
      deal('one', '2025-05-12', 'buy', 83, 9_241.5, ABROAD, {}, 'USD'),
      // The same day, then the 30 days after, then the pool.
      deal('one', '2025-06-02', 'buy', 53, 2_111.6, WIDGETS),
      deal('one', '2025-06-02', 'sell', 307, 13_189.3, WIDGETS, { grossAmount: 13_201.25, fee: 11.95 }),
      deal('one', '2025-06-20', 'buy', 101, 4_051.7, WIDGETS),
      deal('one', '2025-07-01', 'buy', 613, 3_007.4, MILLS),
      // Given to and by a partner, paid back in part, split from another and taken over: see TYPED.
      deal('one', '2024-05-07', 'buy', 209, 5_104.9, SMITHY),
      deal('one', '2025-09-01', 'sell', 120.25, 4_811.2, FUND),
      deal('one', '2025-11-04', 'sell', 31, 4_456.1, ABROAD, {}, 'USD'),
      deal('one', '2026-01-15', 'sell', 127, 5_643.2, { symbol: 'RCKT', name: 'Example Rockets plc' }),
      deal('one', '2026-11-09', 'sell', 61, 3_589.4, WIDGETS, { grossAmount: 3_601.35, fee: 11.95 }),
    ],
    'test',
  );
  await store.appendRecords('research', [ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:USD' }, asOf: '2026-01-01', sources: [{ title: 'Example published series' }], confidence: 'high', data: { base: 'USD', quote: 'GBP', points: [['2025-05-12', 0.7531], ['2025-11-04', 0.7624]].map(([date, rate]) => ({ date, rate })) }, provenance: { setBy: 'agent' }, createdAt: stamp })], 'test');
  await store.addHoldings([held('one', '2026-03-10', [holding(WIDGETS, 529, 23_801.4), holding(FUND, 300.25, 12_310.2), holding(ABROAD, 45, 5_600.9), holding(MILLS, 209, 1_151)]), held('two', '2026-03-12', [holding(MILLS, 404, 2_301), holding(ABROAD, 7, 900)]), held('one', '2026-10-30', [holding(WIDGETS, 529, 24_403.1), holding(FUND, 300.25, 11_409.5), holding(ABROAD, 45, 5_811.3), holding(MILLS, 209, 1_243.2)])], 'test');
  // Every kind of record goes in through its form, as the page sends it.
  for (const kind of KIND_LIST) {
    const holdings = cgtHoldings(store, NOW);
    const made = formInput({ ...startForm({ kind }, holdings, ACCOUNTS), ...TYPED[kind] }, holdings);
    if ('errors' in made) throw new Error(`${kind}: ${JSON.stringify(made.errors)}`);
    const res = await call('POST', '/cgt/adjustments', made.input);
    posted.push([kind, res.status, await res.text()]);
  }
  views = { '2024/25': view('2024/25'), '2025/26': view('2025/26'), '2026/27': view('2026/27') };
  records = { adjustments: store.cgtAdjustments, holdings: cgtHoldings(store, NOW) };
  ret = taxReturn(store, '2025/26', undefined, NOW)!;
});
afterAll(async () => {
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** A part of the page, with the app around it. */
function draw(component: Any, props: Record<string, unknown>, at?: { path: string; url: string; data: [unknown[], unknown][] }): string {
  const client = new QueryClient();
  for (const [key, value] of at?.data ?? []) client.setQueryData(key, value);
  client.setQueryData(['bootstrap'], { accounts: ACCOUNTS, categories: [], institutions: [], earmarks: [] });
  client.setQueryData(['company-accounts'], []);
  const wrap = (c: Any, p: Record<string, unknown>, child: ReactNode) => createElement(c, p, child);
  const shown = at ? createElement(Routes, null, createElement(Route, { path: at.path, element: createElement(component, props) })) : createElement(component, props);
  return renderToStaticMarkup(createElement(MemoryRouter, at ? { initialEntries: [at.url] } : null, createElement(QueryClientProvider, { client }, wrap(web.Prefs, {}, wrap(web.Data, { fallback: 'loading' }, shown)))));
}
const panel = (v: CgtResponse, r: CgtAdjustmentsResponse = records) => draw(web.CgtView, { v, records: r, onAdd: () => undefined, onRemoved: () => undefined });
const words = (html: string) => pieces(html).map((p) => p.text).join('').replace(/\s+/g, ' ');

describe('the Capital gains tab', () => {
  it('says what it is, and carries the disclaimer every return does', () => {
    const text = words(panel(views['2025/26']));
    expect(text).toContain('Arithmetic on your records, not tax advice.');
    expect(text).toContain('You must check everything before you submit');
    expect(text).toContain('Check every disposal against your contract notes');
    expect(text).not.toMatch(/NaN|undefined|Infinity|\[object|-£0\.00/);
  });

  it('heads the year with its figures, and leaves the law’s own limits readable', () => {
    const html = panel(views['2025/26']);
    const text = words(html);
    for (const label of ['Net gain or loss', 'Annual exempt amount', 'Taxable gain', 'Estimated Capital Gains Tax', 'Disposals', 'Gross proceeds']) expect(text).toContain(label);
    const open = pieces(html).filter((p) => p.open).map((p) => p.text);
    for (const limit of ['£3,000', '£50,000', '30 days', '18%', '24%']) expect(open, limit).toContain(limit);
    // One sale has no known cost: the total says it is not in it.
    expect(text).toContain('Leaves out sales not worked out');
  });

  it('says what an earlier year leaves in doubt of its losses, with the way out, though nothing else is in the year', () => {
    const check = '£10,000.00 of earlier years’ losses may be left, but the gains or losses of 2024/25 are not all worked out.';
    const html = panel({ ...empty, losses: { broughtForward: [], carriedForward: [], check, years: ['2024/25'] }, boxes: empty.boxes.map((b) => (b.box === '45' ? { ...b, value: null, check } : b)) });
    expect(words(html)).not.toContain('Nothing to work out');
    expect(words(html)).toContain(`gain not worked out${check}`);
    expect(words(html)).toContain('Give 2024/25’s gains and losses');
    // The amount is hidden in privacy mode.
    expect(pieces(html).filter((x) => x.open).map((x) => x.text).join(' ')).not.toContain('10,000.00');
  });

  it('shows the totals you gave for a year on it, hidden in privacy mode', () => {
    const html = panel({ ...empty, given: { gains: 12_345.6, losses: 0 } });
    expect(words(html)).toContain('You gave £12,345.60 for its gains and £0.00 for its losses');
    expect(words(html)).toContain('Change or take away');
    expect(pieces(html).filter((x) => x.open).map((x) => x.text).join(' ')).not.toContain('12,345.60');
    expect(words(panel({ ...empty, given: { gains: 5 } }))).toContain('and no figure for its losses');
  });

  it('says a platform’s figure left out as a copy, with its amount hidden in privacy mode', () => {
    const v = views['2025/26'];
    expect(words(panel(v))).not.toContain('left out as a copy');
    const html = panel({ ...v, skippedCopies: ['A gain of £8,123.00 (Annual result, Example Broker, 5 Apr 2026) looks like a copy of another figure here, so it is not counted.'] });
    expect(words(html)).toContain('1 figure left out as a copy');
    expect(words(html)).toContain('A gain of £8,123.00 (Annual result, Example Broker, 5 Apr 2026) looks like a copy');
    expect(html).toContain('href="/settings#tax-documents"');
    expect(pieces(html).filter((p) => !p.hidden).map((p) => p.text).join(' ')).not.toMatch(/8,123|5 Apr 2026\)/);
  });

  it('hides an amount in the label of a figure left out, also one the same as a limit in law', () => {
    const v = views['2025/26'];
    for (const [label, left] of [['Gain £3,000', 'Gain'], ['Gain £4,000.00', 'Gain'], ['Broker SEK −40', 'Broker'], ['Gain SEK 1 240', 'Gain'], ['Gain USD 4,000', 'Gain']] as const) {
      const html = panel({ ...v, skippedCopies: [`A gain of €2,500.00 (${label}, Example Broker, 5 Apr 2026) looks like a copy of another figure here, so it is not counted.`] });
      expect(words(html)).toContain(`(${label}, Example Broker, 5 Apr 2026)`);
      const read = pieces(html).filter((p) => !p.hidden).map((p) => p.text).join('').replace(/\s+/g, ' ');
      expect(read).toContain(`A gain of (${left} , Example Broker, ) looks like a copy`);
    }
  });

  it('2024/25: a part for each set of rates, and box 51 for the difference', () => {
    const v = views['2024/25'];
    expect(v.tax!.periods).toHaveLength(2);
    const text = words(panel(v));
    expect(text).toContain('Sold before 30 Oct 2024');
    expect(text).toContain('Sold from 30 Oct 2024');
    for (const rate of ['10%', '20%', '18%', '24%']) expect(text).toContain(rate);
    expect(text).toMatch(/goes in SA108 box 51/);
    expect(text).toMatch(/51Adjustments to Capital Gains Tax/);
    expect(words(panel(views['2025/26']))).not.toContain('box 51');
  });

  it('shows each part of a disposal by the rule it was matched under, in the order of the law', () => {
    const d = views['2025/26'].disposals.find((x) => x.key === WIDGETS.isin)!;
    expect(d.legs.map((l) => l.rule)).toEqual(['same-day', 'thirty-day', 'section-104']);
    const text = words(draw(web.Matching, { d }));
    const at = ['Same day', '30-day rule', 'Section 104 pool'].map((label) => text.indexOf(label));
    expect(at.every((i) => i >= 0) && at[0]! < at[1]! && at[1]! < at[2]!).toBe(true);
    expect(text).toContain('fees £11.95');
    // Bought and sold in dollars: each at its own day's rate.
    const abroad = words(draw(web.Matching, { d: views['2025/26'].disposals.find((x) => x.key === ABROAD.isin)! }));
    expect(abroad).toContain('USD at 0.7624 pounds, published for 4 Nov 2025');
    expect(abroad).toContain('CG78310');
    expect(words(draw(web.PoolHistory, { p: views['2025/26'].pools.find((x) => x.key === ABROAD.isin)! }))).toContain('USD at 0.7531 pounds, published for 12 May 2025');
  });

  it('lists gilts sold apart, as not taxed, with what was sold hidden in privacy mode', () => {
    const sales = [{ key: 'GB00EXAMPLE4', name: 'Treasury 0.5% 31/01/2029', date: '2025-06-02', units: 1_017, proceeds: 99_013.2 }];
    const html = panel({ ...empty, exempt: sales } as CgtResponse, { adjustments: [], holdings: [] });
    expect(words(html)).toContain('Gilts sold: not taxed');
    expect(words(html)).toContain('Treasury 0.5% 31/01/2029');
    const open = pieces(html).filter((p) => p.open).map((p) => p.text).join(' ');
    for (const own of ['1,017', '£99,013.20', '2 Jun 2025']) {
      expect(words(html)).toContain(own);
      expect(open).not.toContain(own);
    }
    expect(words(panel(views['2025/26']))).not.toContain('Gilts sold');
    // A row that gives no units says only what came in.
    expect(words(panel({ ...empty, exempt: [{ ...sales[0]!, units: null }] } as CgtResponse, { adjustments: [], holdings: [] }))).toContain('2 Jun 2025: sold for £99,013.20');
  });

  it('does not say nothing was sold in a year only gilts were', () => {
    const year = (exempt: unknown[]) => words(panel({ ...empty, pools: views['2025/26'].pools, exempt } as CgtResponse, { adjustments: [], holdings: [] }));
    expect(year([])).toContain(`No sales recorded in ${empty.taxYear.label}`);
    const gilts = year([{ key: 'GB00EXAMPLE4', name: 'Treasury 0.5% 31/01/2029', date: '2025-06-02', units: 1_017, proceeds: 99_013.2 }]);
    expect(gilts).toContain(`No taxable sales recorded in ${empty.taxYear.label}`);
    expect(gilts).not.toContain('No sales recorded');
  });

  it('never shows a cost that is not known as nothing', () => {
    const d = views['2025/26'].disposals.find((x) => x.name === 'Example Rockets plc')!;
    expect(d).toMatchObject({ allowableCost: null, gain: null, missingCostUnits: 127 });
    const text = words(draw(web.Matching, { d }));
    expect(text).toContain('No purchase found');
    expect(text).toContain('Not known');
    expect(text).not.toContain('£0.00');
  });

  it('lists what each holding has room for, with what that rests on', () => {
    const v = views['2026/27'];
    expect(v.headroom).toMatchObject({ taxYear: '2026/27', check: expect.any(String) as string, remaining: expect.any(Number) as number });
    const text = words(panel(v));
    expect(text).toContain('Bed and ISA and loss headroom, 2026/27');
    expect(text).toContain('Arithmetic on your records, not advice');
    expect(text).toContain('What is left rests on this.');
    expect(text).toContain('Sold in the last 30 days');
    // With a gain that is not known, nothing is said to be left.
    const unknown = words(panel({ ...v, headroom: { ...v.headroom, remaining: null, netGains: null } }));
    expect(unknown).toContain('so nothing here rests on them');
  });

  it('with nothing taxable, says what counts and offers what could still be recorded', () => {
    const html = panel(empty, { adjustments: [], holdings: [] });
    const text = words(html);
    expect(text).toContain('Nothing to work out for 2026/27');
    expect(text).toContain('general investment account (GIA)');
    expect(text).toContain('Add a loss from an earlier year');
    expect(text).toContain('Add an opening holding');
    expect(html).not.toContain('<table');
    // Records given already are still there to see and take away.
    expect(words(panel(empty))).toContain('Your capital gains records');
  });

  it('names every table, field and button', () => {
    for (const v of Object.values(views)) {
      const html = panel(v);
      for (const t of html.matchAll(/<table\b([^>]*)>/g)) expect(t[1]).toContain('aria-label=');
      for (const b of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) expect(/aria-label="[^"]+"/.test(b[1]!) || b[2]!.replace(/<[^>]+>/g, '').trim() !== '', b[0]).toBe(true);
    }
  });
});

describe('corporate actions and transfers', () => {
  const v = () => views['2025/26'];
  const card = (x = v()) => words(panel(x));

  it('are listed for their year, each with what was done, by which rule, and its pools before and after', () => {
    // The split was before any of the share was held, so it changed no pool.
    expect(v().corporateActions.map((a) => a.kind)).toEqual(['spouse_transfer_in', 'spouse_transfer_out', 'return_of_capital', 'demerger', 'share_exchange']);
    const text = card();
    expect(text).toContain('Corporate actions and transfers in 2025/26');
    expect(text).toContain('£217.35 in money is small beside the shares, so it comes off their cost and nothing is taxed now (TCGA 1992 s122(2)).');
    expect(text).toContain('87 units of Example Forge plc');
    expect(text).toMatch(/£4,013\.60 in money is a disposal of part of the shares\. £[\d,.]+ of their cost goes with it/);
    for (const head of ['Units before', 'Units after', 'Cost before', 'Cost after']) expect(text).toContain(head);
    expect(card(views['2026/27'])).not.toContain('Corporate actions and transfers in');
  });

  it('say what each way of taking money that came does, and a cost not known is never £0', () => {
    const a = v().corporateActions.find((x) => x.kind === 'return_of_capital')!;
    const said = (cash: NonNullable<typeof a.cash>) => card({ ...v(), corporateActions: [{ ...a, cash }] });
    expect(card({ ...v(), corporateActions: [{ ...a, kind: 'stock_split', ratio: { to: 3, from: 2 } }] })).toContain('3 new for every 2 old. The new shares stand for the old: the same cost, and no sale (TCGA 1992 s127).');
    expect(said({ amount: 900, treatment: 'past-cost', cost: 611, gain: 289 })).toContain('It takes all £611.00 of that, and the other £289.00 is a gain, as you can elect (TCGA 1992 s122(4)).');
    expect(said({ amount: 9_000, treatment: 'not-known', cost: null, gain: null })).toContain('what goes with it of their cost is not known');
    expect(said({ amount: 9_000, treatment: 'part-disposal', cost: null, gain: null })).toContain('What goes with it of their cost is not known.');
    const fund = card({ ...v(), corporateActions: [{ ...a, kind: 'equalisation', cash: { amount: 21.15, treatment: 'off-cost', cost: 21.15, gain: 0 } }] });
    expect(fund).toContain('it is not income, and £21.15 comes off their cost (CG57705)');
  });

  it('are in each pool’s own history, by the other share’s name', () => {
    const history = (key: string) => words(draw(web.PoolHistory, { p: v().pools.find((x) => x.key === key)! }));
    const old = history(SMITHY.isin);
    for (const line of ['Given to your spouse or civil partner', 'Capital paid back', 'Part of the cost went to Example Anvils plc', 'Given for Example Forge plc', 'From your spouse or civil partner, at what they cost your partner']) expect(old).toContain(line);
    expect(history('GB00EXAMPLG9')).toContain('Came for Example Smithy plc');
    expect(history(FUND.isin)).toContain('Fund equalisation');
  });

  it('money that came with a takeover is a disposal with no share sold', () => {
    const d = v().disposals.find((x) => x.cash)!;
    expect(d).toMatchObject({ units: 0, cash: 'exchange', grossProceeds: 4_013.6 });
    const text = words(draw(web.Matching, { d }));
    expect(text).toContain('The part of the pool’s cost that goes with the money');
    expect(text).toContain('What came, with no share sold');
    expect(text).toContain('Money from a takeover, as you gave it');
    expect(card()).toContain('Money from a takeover');
  });

  it('are asked for what their rule needs, and no more', () => {
    const errors = (kind: CgtKind, change: Partial<RecordForm>) => {
      const made = formInput({ ...startForm({ kind }, records.holdings, ACCOUNTS), ...TYPED[kind], ...change }, records.holdings);
      return 'errors' in made ? Object.keys(made.errors) : [];
    };
    expect(errors('share_exchange', { cash: undefined, newValue: undefined })).toEqual([]);
    expect(errors('share_exchange', { newValue: undefined })).toEqual(['newValue']);
    expect(errors('share_exchange', { newShare: SMITHY.isin })).toEqual(['newShare']);
    expect(errors('demerger', { keptValue: undefined, newOther: ' ' })).toEqual(['newOther', 'keptValue']);
    expect(errors('return_of_capital', { amount: 3_000 })).toEqual([]);
    expect(errors('return_of_capital', { amount: 3_000.01 })).toEqual(['keptValue']);
    expect(errors('return_of_capital', { amount: 3_000.01, keptValue: 0 })).toEqual([]);
    expect(errors('spouse_transfer_in', { cost: undefined })).toEqual(['cost']);
  });
});

describe('what settles each check', () => {
  const problem = (code: CgtProblemView['code'], text = 'x', key: string | null = WIDGETS.isin): CgtProblemView => ({ code, text, effect: 'check', ...(key ? { key } : {}) });
  const labels = (p: CgtProblemView) => actionsFor(p, views['2025/26'], ACCOUNTS).map((a) => a.label);

  it('has words for every problem there can be, and a way out of each that you can settle', () => {
    expect(Object.keys(PROBLEM_TITLES).sort()).toEqual([...CGT_PROBLEMS].sort());
    expect(labels(problem('missing-cost'))[0]).toBe('Add opening holding');
    expect(labels(problem('unknown-cost'))).toEqual(['Add opening holding']);
    expect(labels(problem('corporate-action'))).toEqual(['Add opening holding', 'See your records']);
    expect(labels({ ...problem('corporate-action'), effect: 'unknown' })).toEqual(['Record takeover', 'Record demerger', 'Add opening holding']);
    expect(labels(problem('value-needed'))).toEqual(['See your records']);
    expect(labels(problem('over-cost'))).toEqual(['See your records']);
    expect(labels(problem('split-ratio'))).toEqual(['Record split']);
    expect(labels(problem('split-not-recorded'))[0]).toBe('Record split');
    expect(labels(problem('possible-move'))).toEqual(['Confirm transfer', 'Add manual disposal']);
    expect(labels(problem('missing-disposal'))).toEqual(['Add manual disposal', 'Confirm transfer', 'Confirm holding']);
    expect(labels(problem('units-mismatch'))).toEqual(['Confirm transfer', 'Add opening holding', 'Confirm holding']);
    expect(labels(problem('not-covered', 'x', null))[0]).toBe('Open Data health');
    expect(labels(problem('stated-cost'))).toEqual(['See your records']);
    expect(labels(problem('window-open', 'confirm in Settings → Data health'))).toEqual(['Open Data health']);
    // Each of these had none to begin with.
    expect(labels(problem('missing-rate'))).toEqual(['Add exchange rate']);
    expect(labels(problem('rate-fallback'))).toEqual(['Add exchange rate']);
    expect(labels(problem('rate-unverified'))).toEqual(['Add exchange rate', 'Add opening holding']);
    expect(labels(problem('identity'))).toEqual(['Import a statement with its ISIN']);
    expect(labels(problem('price-gap'))).toEqual(['Import a statement that shows the charge']);
    // Time alone settles this one, and no other is left without a way out.
    expect(CGT_PROBLEMS.filter((code) => !labels(problem(code)).length)).toEqual(['window-open']);
  });

  it('links only to pages and tabs there are', async () => {
    const settings = await readFile(new URL('../src/web/pages/Settings.tsx', import.meta.url), 'utf8');
    const to = CGT_PROBLEMS.flatMap((code) => [problem(code), problem(code, 'Data health', null)]).flatMap((p) => actionsFor(p, views['2025/26'], ACCOUNTS)).flatMap((a) => ('to' in a ? [a.to] : []));
    expect(to.length).toBeGreaterThan(4);
    for (const link of new Set(to)) {
      const [page, tab] = link.split('#');
      expect(['/settings', '/import', '/transactions']).toContain(page!.split('?')[0]);
      if (tab) expect(settings).toContain(`section === '${tab}'`);
    }
  });

  it('fills in what the problem already says: the shares, how many, and the accounts', () => {
    const v = views['2025/26'];
    const add = (code: CgtProblemView['code']) => {
      const first = actionsFor(v.problems.find((p) => p.code === code)!, v, ACCOUNTS)[0]!;
      return 'add' in first ? first.add : undefined;
    };
    expect(add('missing-cost')).toEqual({ kind: 'opening_pool', share: 'symbol:RCKT', units: 127 });
    // "Example Broker" begins the other's name, and is not taken for it.
    expect(add('possible-move')).toEqual({ kind: 'account_transfer', share: MILLS.isin, units: 404, fromAccountId: 'one', toAccountId: 'two' });
    const draft = (p: CgtProblemView, label: string): Draft | undefined => actionsFor(p, v, ACCOUNTS).flatMap((a) => (a.label === label && 'add' in a ? [a.add] : []))[0];
    const about = { units: 60, date: '2026-02-01' };
    // What an account held on the day of its list is the question: the day is filled in, and how many is not.
    expect(draft({ ...problem('missing-disposal', 'Your trades on Example Broker come to 60'), about }, 'Confirm holding')).toEqual({ kind: 'confirmed_holding', share: WIDGETS.isin, accountId: 'one', date: '2026-02-01' });
    // A missing sale was some day before it, which only you know, and the tax year goes by it.
    expect(draft({ ...problem('missing-disposal'), about }, 'Add manual disposal')).toEqual({ kind: 'manual_disposal', share: WIDGETS.isin, units: 60 });
    expect(draft({ ...problem('split-ratio'), about: { date: '2025-07-16' } }, 'Record split')).toEqual({ kind: 'stock_split', share: WIDGETS.isin, date: '2025-07-16' });
    // All of a holding after something is counted from the start of the day after it.
    expect(draft({ ...problem('corporate-action'), about: { date: '2025-07-31' } }, 'Add opening holding')).toEqual({ kind: 'opening_pool', share: WIDGETS.isin, whole: true, date: '2025-08-01' });
  });

  it('puts the ones that leave a gain unknown first, each with its button beside it', () => {
    const html = panel(views['2025/26']);
    const text = words(html);
    expect(text.indexOf(PROBLEM_TITLES['missing-cost'])).toBeLessThan(text.indexOf(PROBLEM_TITLES['possible-move']));
    expect(text).toContain('Confirm transfer');
    expect(html).toContain('href="/settings#health"');
  });
});

describe('your records', () => {
  it('every kind goes in through its form, and the server keeps it', () => {
    expect(KIND_GROUPS.flatMap((g) => g.kinds).sort()).toEqual([...KIND_LIST].sort());
    expect(posted).toEqual(KIND_LIST.map((k) => [k, 201, expect.any(String) as string]));
    expect(records.adjustments.map((a) => a.kind).sort()).toEqual([...KIND_LIST].sort());
    expect(records.adjustments.find((a) => a.kind === 'manual_disposal')).toMatchObject({ name: 'Example Private Ltd', proceedsGbp: 2_517.3, feesGbp: 23.1, allowableCostGbp: 419.2 });
  });

  it('says what is still to fill in, and takes nothing left empty as 0', () => {
    for (const kind of KIND_LIST) {
      const made = formInput(startForm({ kind }, records.holdings, ACCOUNTS), records.holdings);
      expect('errors' in made && Object.keys(made.errors).length, kind).toBeGreaterThanOrEqual(2);
    }
    // A sale's cost and fees are for the pool, and for no fees, unless you give them.
    const { cost: _cost, fees: _fees, ...rest } = TYPED.manual_disposal;
    const made = formInput({ ...startForm({ kind: 'manual_disposal' }, records.holdings, ACCOUNTS), ...rest }, records.holdings);
    expect('input' in made && made.input).not.toHaveProperty('allowableCostGbp');
    expect('input' in made && made.input).not.toHaveProperty('feesGbp');
    // None held is an answer; no answer is not.
    const none = formInput({ ...startForm({ kind: 'confirmed_holding' }, records.holdings, ACCOUNTS), ...TYPED.confirmed_holding, units: 0 }, records.holdings);
    expect('input' in none && CgtAdjustmentInputSchema.parse(none.input)).toMatchObject({ units: 0 });
  });

  it('takes a share that is not listed by its ISIN, its code or its name', () => {
    const typed = (otherShare: string, otherName = '') => {
      const made = formInput({ ...startForm({ kind: 'opening_pool' }, [], ACCOUNTS), date: '2024-05-01', units: 1, cost: 0, otherShare, otherName }, []);
      return 'input' in made && made.input.kind === 'opening_pool' ? { key: made.input.instrumentKey, isin: made.input.isin, name: made.input.name } : undefined;
    };
    expect(typed(' gb00example1 ')).toEqual({ key: 'GB00EXAMPLE1', isin: 'GB00EXAMPLE1', name: undefined });
    expect(typed('EXA', 'Example Widgets plc')).toEqual({ key: 'EXA', isin: undefined, name: 'Example Widgets plc' });
    expect(typed('Example Private Ltd')).toEqual({ key: 'Example Private Ltd', isin: undefined, name: 'Example Private Ltd' });
    expect(typed('  ')).toBeUndefined();
  });

  it('offers the accounts the server takes: taxable ones, and no other', () => {
    for (const type of Object.keys(ACCOUNT_TYPE_META) as AccountType[])
      for (const extra of [{}, { balanceMode: 'market' as const }, { balanceMode: 'ledger' as const }, { companyId: 'example-co' }]) expect(taxable({ type, ...extra }), `${type} ${JSON.stringify(extra)}`).toBe(isCgtAccount({ type, ...extra }));
  });

  it('names each field, and hides what is typed in it', () => {
    for (const kind of KIND_LIST) {
      const html = draw(web.RecordFields, { form: { ...startForm({ kind }, records.holdings, ACCOUNTS), ...TYPED[kind] }, errors: {}, holdings: records.holdings, accounts: ACCOUNTS.slice(0, 2), onChange: () => undefined });
      const fields = [...html.matchAll(/<(input|select)\b([^>]*)>/g)];
      expect(fields.length, kind).toBeGreaterThanOrEqual(3);
      for (const f of fields) {
        const inLabel = html.lastIndexOf('<label', f.index) > html.lastIndexOf('</label>', f.index);
        const id = /\bid="([^"]+)"/.exec(f[2]!)?.[1];
        expect(inLabel || (id !== undefined && html.includes(`for="${id}"`)), f[0]).toBe(true);
        if (f[1] === 'input' && (f[2]!.includes('inputMode="decimal"') || f[2]!.includes('type="date"') || f[2]!.includes('Where it comes from'))) expect(f[2], kind).toMatch(/class="[^"]*\bsensitive\b/);
      }
    }
  });
});

describe('privacy mode', () => {
  /** An amount, a day, a number of shares: anything that says how much, how many or when. */
  const FIGURE = /£|\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b|\b\d[\d,]*(?:\.\d+)? (?:of|units|sold|new|old|bought|from)\b|\d\.\d/;
  const readable = (html: string) => pieces(html).filter((p) => !p.hidden && !p.open).map((p) => p.text).filter((t) => FIGURE.test(t));
  /** Never blurred, so they hold no figure at all. */
  const labelled = (html: string) => [...html.matchAll(/\s(?:title|aria-label)="([^"]*)"/g)].map((m) => m[1]!).filter((t) => FIGURE.test(t));

  it.each(['2024/25', '2025/26', '2026/27'] as const)('leaves nothing of yours to read on the tab for %s', (year) => {
    const html = panel(views[year]);
    expect(readable(html)).toEqual([]);
    expect(labelled(html)).toEqual([]);
    // How many you sold is a figure too, and whether that is over a limit.
    expect(pieces(html).filter((p) => !p.hidden).map((p) => p.text).join(' ')).not.toMatch(/(?:Both are|Proceeds are|Gains are|Neither is) over/);
  });

  it('nor in any disposal’s working, any pool’s, or what the server says of a record', () => {
    for (const v of Object.values(views)) {
      for (const d of v.disposals) expect(readable(draw(web.Matching, { d })), d.name).toEqual([]);
      for (const p of v.pools) expect(readable(draw(web.PoolHistory, { p })), p.name).toEqual([]);
    }
    const error = new Error('60 of Example Widgets plc left on 3 May 2025 for £1,234.50.');
    expect(readable(draw(web.RecordError, { error }))).toEqual([]);
  });

  it('hides how many and when in a sentence, and keeps its laws, its limits and its codes', () => {
    const own = (s: string) => parts(s).filter((p) => p.own).map((p) => p.text);
    expect(own('Your trades on Example Broker come to 60 of Example Widgets plc, but its holdings on 1 Feb 2026 show none')).toEqual(['60', '1 Feb 2026', 'none']);
    expect(own('do not cover 6 Apr – 31 Dec 2024: 12.5 units, 1,234 in all.')).toEqual(['6 Apr', '31 Dec 2024', '12.5', '1,234']);
    expect(own('within 4 years (TCGA 1992 s16(2A)), CG78310, box 24, 2024/25, 18%, 30 days, the 30-day rule, GB00EXAMPLE1, £3,000')).toEqual([]);
    expect(own('none of your trades are of it')).toEqual([]);
    // The words are all still there, in order.
    const s = '400 of Example Mills plc left on 10 Mar 2026.';
    expect(parts(s).map((p) => p.text).join('')).toBe(s);
  });
});

describe('the return’s Capital Gains page', () => {
  it('has its boxes in the order of its form, with a way to each disposal’s working', () => {
    const html = draw(web.TaxReturn, { r: ret });
    const at = ['23', '24', '25', '26', '27', '45', '47'].map((b) => html.indexOf(`id="ret-SA108-${b}"`));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toContain('href="/tax/capital-gains?year=2025%2F26"');
    expect(words(html)).toContain('Each disposal’s working');
  });

  it('asks whether income your funds kept is in the income boxes, and says what you gave', () => {
    const q = ret.questions.find((x) => x.key === 'q:fund-income')!;
    expect(q).toMatchObject({ state: 'unanswered' });
    const html = draw(web.TaxReturn, { r: { ...ret, questions: [q] } });
    const text = words(html);
    expect(html).toContain('id="ret-q-fund-income"');
    expect(text).toContain('Is the income your funds kept in the year in the interest and dividend boxes?');
    expect(text).toContain('£112.40 on 31 May 2025');
    expect(text).toContain('See what you gave');
  });

  it('hides its amounts, how many shares and when, in its boxes, its traces and what is left to settle', () => {
    const page = ret.pages.find((p) => p.id === 'SA108')!;
    // A box shows its working at once while it is missing, so each is drawn open.
    const boxes = page.boxes.map((b) => ({ ...b, state: 'missing' as const }));
    const blockers = ret.readiness.blockers.filter((b) => b.key.startsWith('SA108'));
    expect(blockers.length).toBeGreaterThan(2);
    const html = draw(web.TaxReturn, { r: { ...ret, pages: [{ ...page, boxes }], questions: ret.questions.filter((q) => q.key === 'q:fund-income'), readiness: { ready: false, blockers }, checks: [] } });
    expect(words(html)).toContain('sold (53 bought the same day, 101 bought in the 30 days after, 153 from the pool)');
    const left = pieces(html).filter((p) => !p.hidden && !p.open).map((p) => p.text);
    const units = left.filter((t) => /\b\d[\d,]*(?:\.\d+)? (?:of|units|sold|bought|from the)\b/.test(t));
    expect(units).toEqual([]);
    // Days: only those of the return itself (when it is due), never one you dealt on.
    const days = [...page.boxes.flatMap((b) => b.trace), ...views['2025/26'].disposals].flatMap((t) => (t.date ? [t.date] : []));
    expect(days.length).toBeGreaterThan(5);
    expect(left.filter((t) => /(?:2 Jun|21 Aug|1 Sep|4 Nov) 2025|15 Jan 2026|31 May 2025|30 Jun 2025/.test(t))).toEqual([]);
  });
});

// Records made of gaps: an unknown cost of each kind, a sale that does not say what was sold, and a code of two shares.
const NOTE = 'Certificate 03/05/2024, £5,000 for 250 with Pat, or 1.5k on 2025-05-03';
const SHARES = {
  yen: { symbol: 'YENN', name: 'Example Kabushiki' },
  free: { symbol: 'FREE', name: 'Example Gifts plc' },
  gift: { symbol: 'GIFT', name: 'Example Presents plc' },
  merged: { symbol: 'MRG', name: 'Example Merged plc' },
  split: { symbol: 'SPLT', name: 'Example Splitters plc' },
  gap: { symbol: 'GAP', name: 'Example Gaps plc' },
  rockets: { symbol: 'RCKT', name: 'Example Rockets plc' },
  one: { isin: 'GB00EXAMPLE1', symbol: 'DUP', name: 'Example Doubles plc' },
  two: { isin: 'GB00EXAMPLM5', symbol: 'DUP', name: 'Example Doubles Trust' },
};
const GAPS: Transaction[] = [
  // Bought and sold in yen, with a charge, and no rate for either day.
  deal('one', '2023-07-05', 'buy', 25, 1_200, SHARES.yen, { fee: 30 }, 'JPY'),
  deal('one', '2025-08-18', 'sell', 10, 700, SHARES.yen, { fee: 20 }, 'JPY'),
  // Given, with nothing to say what they were worth; and given in euros, at the platform's own rate.
  deal('one', '2024-07-05', 'buy', 12, 0, SHARES.free),
  deal('one', '2025-08-19', 'sell', 5, 240, SHARES.free),
  deal('one', '2024-07-08', 'buy', 8, 0, SHARES.gift, { unitPrice: 10, priceCurrency: 'EUR', fxRate: 0.85 }),
  deal('one', '2025-08-21', 'sell', 4, 90, SHARES.gift),
  deal('one', '2023-07-03', 'buy', 90, 900, SHARES.merged),
  { ...deal('one', '2025-07-15', 'buy', 1, 0, SHARES.merged), type: 'Merger', trade: { side: 'corporate_action', ...SHARES.merged } },
  deal('one', '2025-08-15', 'sell', 40, 700, SHARES.merged),
  deal('one', '2023-07-04', 'buy', 60, 660, SHARES.split),
  { ...deal('one', '2025-07-16', 'buy', 1, 0, SHARES.split), trade: { side: 'split', ...SHARES.split } },
  // Sold whole, for less than its price: a pool with nothing left in it.
  deal('one', '2024-07-06', 'buy', 100, 1_000, SHARES.gap),
  deal('one', '2025-08-20', 'sell', 100, 1_500, SHARES.gap, { unitPrice: 17, priceCurrency: 'GBP' }),
  deal('one', '2026-01-15', 'sell', 127, 5_643.2, SHARES.rockets),
  deal('one', '2024-07-09', 'buy', 10, 100, SHARES.one),
  deal('one', '2024-07-09', 'buy', 10, 100, SHARES.two),
  deal('one', '2025-08-22', 'sell', 3, 45, { symbol: 'DUP', name: 'Example Doubles' }),
  // Gains over the exempt amount of a year with no return here.
  deal('one', '2023-05-02', 'buy', 1_000, 1_000, MILLS),
  deal('one', '2024-08-12', 'sell', 900, 9_900, MILLS),
  { id: `tx_${hex()}`, accountId: 'one', date: '2025-10-02', amount: 812.34, currency: 'GBP', description: 'Sale of investment', category: 'trade', source: {} },
];

describe('a year with gaps', () => {
  let where: string;
  let gappy: App;
  let year: CgtResponse;
  const view = (label = '2025/26') => cgtView(gappy.ctx.store, parseTaxYear(label)!, { basicBandLeft: 6_123.45, basis: 'estimate' }, NOW);
  const holdings = () => cgtHoldings(gappy.ctx.store, NOW);
  const send = async (method: string, url: string, body?: unknown) => gappy.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const problemOf = (code: CgtProblemView['code'], name?: string) => view().problems.find((p) => p.code === code && (!name || p.text.includes(name)));
  const pressed = (p: CgtProblemView, label: string): Draft => actionsFor(p, view(), ACCOUNTS).flatMap((a) => (a.label === label && 'add' in a ? [a.add] : []))[0]!;
  /** A check's own button pressed, the rest typed in, and saved as the page saves it. */
  const settle = async (p: CgtProblemView, label: string, typed: Partial<RecordForm>) => {
    const made = formInput({ ...startForm(pressed(p, label) as RecordDraft, holdings(), ACCOUNTS), ...typed }, holdings());
    if ('errors' in made) throw new Error(JSON.stringify(made.errors));
    const res = await send('POST', '/cgt/adjustments', made.input);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as CgtAdjustment;
  };
  const open = (html: string) => pieces(html).filter((p) => !p.hidden).map((p) => p.text).join(' ');

  beforeAll(async () => {
    where = await mkdtemp(path.join(os.tmpdir(), 'finance-cgt-gaps-'));
    gappy = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(where, 'data'), FINANCE_WORK_DIR: path.join(where, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    const { store } = gappy.ctx;
    await store.setAccounts([ACCOUNTS[0]!]);
    await store.addCoverageConfirmations([{ id: 'cov_000000000001', accountId: 'one', from: '2023-04-06', to: '2026-11-24', confirmedAt: stamp }]);
    await store.addTransactions(GAPS, 'test');
    year = view();
  });
  afterAll(async () => {
    await gappy.close();
    await rm(where, { recursive: true, force: true, maxRetries: 5 });
  });

  it('never shows a cost that is not known as nothing: not of a part of a sale, not of a pool, not in its history', () => {
    const unknown = year.disposals.filter((d) => d.allowableCost === null);
    expect(unknown.map((d) => d.name).sort()).toEqual(['Example Doubles', 'Example Gifts plc', 'Example Kabushiki', 'Example Merged plc', 'Example Rockets plc']);
    for (const d of unknown) {
      for (const l of d.legs) expect([l.allowableCost, l.pool?.allowableCost ?? null], d.name).toEqual([null, null]);
      const text = words(draw(web.Matching, { d }));
      expect(text, d.name).toContain('Not known');
      expect(text, d.name).not.toContain('£0.00');
    }
    // From the pool, its words say so too: neither a total nor an average.
    for (const name of ['Example Kabushiki', 'Example Gifts plc', 'Example Merged plc']) expect(words(draw(web.Matching, { d: unknown.find((d) => d.name === name)! })), name).toContain('held, at a cost not known');

    const pool = (name: string) => year.pools.find((p) => p.name === name)!;
    expect(pool('Example Kabushiki')).toMatchObject({ units: 15, allowableCost: null, changes: [{ kind: 'purchase', cost: null, costAfter: null }, { kind: 'disposal', cost: null, costAfter: null }] });
    expect(pool('Example Gifts plc')).toMatchObject({ units: 7, allowableCost: null, changes: [{ cost: null, costAfter: null }, { cost: null, costAfter: null }] });
    // What was paid before a merger is known, and nothing after it is.
    expect(pool('Example Merged plc')).toMatchObject({ allowableCost: null, changes: [{ kind: 'purchase', cost: 900, costAfter: 900 }, { kind: 'disposal', cost: null, costAfter: null }] });
    for (const p of year.pools.filter((x) => x.allowableCost === null)) expect(words(draw(web.PoolHistory, { p })), p.name).not.toContain('£0.00');
  });

  it('and shows a pool with nothing left in it as what it is: a cost of £0.00', () => {
    const p = year.pools.find((x) => x.name === 'Example Gaps plc')!;
    expect(p).toMatchObject({ units: 0, allowableCost: 0, changes: [{ cost: 1_000, costAfter: 1_000 }, { cost: -1_000, unitsAfter: 0, costAfter: 0 }] });
    expect(words(draw(web.PoolHistory, { p }))).toMatch(/Cost after£0\.00/);
  });

  it('nor shows a charge with no exchange rate as nothing', () => {
    const d = year.disposals.find((x) => x.name === 'Example Kabushiki')!;
    expect(d).toMatchObject({ grossProceeds: null, disposalCosts: null, sales: [{ fees: null, stampDuty: 0 }] });
    const text = words(draw(web.DisposalsTable, { disposals: [d], label: 'Disposals' }));
    expect(text).not.toContain('£0.00');
    expect(words(draw(web.Matching, { d }))).toContain('fees not known');
  });

  it('says of every total it touches that sales are left out of it', () => {
    const caveat = 'Leaves out sales not worked out';
    const said = (v: CgtResponse) => words(draw(web.Headlines, { v })).split(caveat).length - 1;
    // Net gain, taxable gain and tax.
    expect(said(year)).toBe(3);
    // The one gap is a sale that does not say what was sold: no disposal is incomplete, and the year is.
    const unread = { ...year, disposals: year.disposals.filter((d) => !d.incomplete), problems: year.problems.filter((p) => p.code === 'unread-trade') };
    expect([unread.disposals.length, unread.problems.map((p) => p.effect)]).toEqual([2, ['unknown']]);
    expect(said(unread)).toBe(3);
    expect(words(panel(unread))).toContain('Some sales are not worked out, so this is not the whole year’s gains or tax.');
    // Only something to check, a sale that may be missing among them: the totals may change.
    const check = { ...unread, problems: [{ code: 'not-covered' as const, effect: 'check' as const, text: 'x' }] };
    expect(words(draw(web.Headlines, { v: check })).match(/May change: checks to settle/g)?.length).toBeGreaterThanOrEqual(3);
    expect(words(draw(web.Headlines, { v: { ...check, problems: [], complete: true, boxes: check.boxes.map(({ check: _check, ...b }) => b) } }))).not.toMatch(/May change|Leaves out/);
  });

  it('names a share as you would, and never saves the working’s own key as its name', async () => {
    const p = problemOf('missing-cost', '127')!;
    // It was sold and never bought, so it is in no pool: it is on the list all the same.
    expect(holdings()).toContainEqual({ key: 'symbol:RCKT', name: 'Example Rockets plc' });
    expect(holdings().some((h) => /^(?:symbol|sedol|name):/.test(h.name))).toBe(false);
    // A code of two shares is of neither.
    expect(holdings().map((h) => h.key)).not.toContain('symbol:DUP');
    const record = await settle(p, 'Add opening holding', { date: '2024-05-01', cost: 2_000 });
    expect(record).toMatchObject({ instrumentKey: 'symbol:RCKT', name: 'Example Rockets plc', units: 127 });
    expect(problemOf('missing-cost', '127')).toBeUndefined();
    expect((await send('DELETE', `/cgt/adjustments/${record.id}`)).status).toBe(200);
    // Not on the list, it is typed in as you would type it, and sent by the key that settles the check.
    const start = startForm({ kind: 'opening_pool', share: 'symbol:RCKT', units: 1 }, [{ key: 'X', name: 'X' }], []);
    expect(start).toMatchObject({ share: OTHER, otherShare: 'RCKT', otherName: '' });
    const made = (over: Partial<RecordForm>) => formInput({ ...start, date: '2024-05-01', cost: 1, ...over }, []);
    expect(made({})).toMatchObject({ input: { instrumentKey: 'symbol:RCKT' } });
    expect(made({})).not.toHaveProperty('input.name');
    expect(made({ otherShare: 'EXA' })).toMatchObject({ input: { instrumentKey: 'EXA' } });
    for (const share of ['name:example private ltd', 'sedol:B0XMPL1']) expect(JSON.stringify(startForm({ kind: 'opening_pool', share }, [], [])).match(/"otherShare":"(?:name|sedol):/), share).toBeNull();
  });

  it('keeps a name you typed as you typed it', async () => {
    const made = await send('POST', '/cgt/adjustments', { kind: 'manual_disposal', instrumentKey: 'Example Private Ltd', name: 'Example Private Ltd', date: '2025-08-23', units: 11, proceedsGbp: 2_517.3, allowableCostGbp: 419.2 });
    const { id } = (await made.json()) as CgtAdjustment;
    const d = view().disposals.find((x) => x.date === '2025-08-23')!;
    expect(d.name).toBe('Example Private Ltd');
    // Its key is no code to show under it.
    expect(words(draw(web.DisposalsTable, { disposals: [d], label: 'x' }))).not.toContain('EXAMPLE PRIVATE LTD');
    expect((await send('DELETE', `/cgt/adjustments/${id}`)).status).toBe(200);
  });

  it('a check with no rate of its day opens a rate of that day, and saving it settles the check', async () => {
    const missing = problemOf('missing-rate', '18 Aug 2025')!;
    expect(pressed(missing, 'Add exchange rate')).toEqual({ kind: 'exchange_rate', currency: 'JPY', date: '2025-08-18' });
    const give = (input: unknown) => send('POST', '/exchange-rates', input);
    const typed = rateInput({ currency: 'jpy', date: '2025-08-18', rate: 0.005, source: ' ' });
    expect(typed).toEqual({ input: { currency: 'JPY', date: '2025-08-18', rate: 0.005 } });
    expect((await give('input' in typed && typed.input)).status).toBe(201);
    expect(problemOf('missing-rate')).toBeUndefined();
    // The purchase now goes by that later rate, to check until it has one of its own.
    const other = view().problems.find((p) => p.code === 'rate-fallback' && p.about?.date === '2023-07-05')!;
    expect(pressed(other, 'Add exchange rate')).toEqual({ kind: 'exchange_rate', currency: 'JPY', date: '2023-07-05' });
    expect((await give({ currency: 'JPY', date: '2023-07-05', rate: 0.006 })).status).toBe(201);
    expect(view().problems.filter((p) => p.about?.currency === 'JPY')).toEqual([]);
    // ¥1,200 at 0.006, for 25: 10 of them, and ¥720 raised at 0.005 less its charge.
    expect(view().disposals.find((d) => d.name === 'Example Kabushiki')).toMatchObject({ allowableCost: 2.88, grossProceeds: 3.6, disposalCosts: 0.1, gain: 0.62 });
    // Typed wrong, it is given again: back to the first figure too.
    for (const rate of [0.05, 0.005]) expect((await give({ currency: 'JPY', date: '2025-08-18', rate })).status).toBe(201);
    expect(view().disposals.find((d) => d.name === 'Example Kabushiki')!.sales[0]!.fx).toEqual({ currency: 'JPY', source: 'dated', rate: 0.005, rateDate: '2025-08-18' });

    const unsure = problemOf('rate-unverified')!;
    expect(pressed(unsure, 'Add exchange rate')).toEqual({ kind: 'exchange_rate', currency: 'EUR', date: '2024-07-08' });
    expect((await give({ currency: 'EUR', date: '2024-07-08', rate: 0.846 })).status).toBe(201);
    expect(problemOf('rate-unverified')).toBeUndefined();
  });

  it('a rate of yours wins over one an agent or a feed records for its day, and only you give one', async () => {
    const { store } = gappy.ctx;
    await store.appendRecords('research', [ResearchSchema.parse({ id: `res_${hex()}`, kind: 'fx.rates', subject: { topic: 'fx:JPY' }, asOf: '2099-01-01', sources: [{ title: 'Example published series' }], data: { base: 'JPY', quote: 'GBP', points: [{ date: '2025-08-18', rate: 0.0099 }] }, provenance: { setBy: 'agent' }, createdAt: '2099-01-01T00:00:00+00:00' })], 'test');
    expect(view().disposals.find((d) => d.name === 'Example Kabushiki')!.sales[0]!.fx.rate).toBe(0.005);
    const token = (await gappy.ctx.tokens.create({ name: 'Test agent', scopes: ['records', 'imports', 'jobs'], days: 1 })).token;
    const res = await gappy.app.request('http://127.0.0.1/api/exchange-rates', { method: 'POST', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ currency: 'JPY', date: '2025-08-18', rate: 1 }) });
    expect(res.status).toBe(403);
    for (const [bad, says] of [[{ currency: 'GBP', date: '2025-08-18', rate: 1 }, 'currency'], [{ currency: 'JPY', date: '2099-08-18', rate: 1 }, 'day'], [{ currency: 'JPY', date: '2025-08-18', rate: 0 }, 'rate']] as const) {
      const refused = await send('POST', '/exchange-rates', bad);
      expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, expect.stringMatching(new RegExp(`^The ${says}: `)) as string]);
    }
    expect(rateInput({ currency: '', date: '', source: '' })).toEqual({ errors: { currency: expect.any(String) as string, date: 'Give the day.', rate: 'Give a number more than 0.' } });
    expect(rateInput({ currency: 'GBP', date: '2099-01-01', rate: 1, source: '' })).toMatchObject({ errors: { currency: 'Pounds need no rate.', date: 'That day has not come yet.' } });
  });

  it('shares given with no price, and a merger, are settled by the whole holding the button starts', async () => {
    await settle(problemOf('unknown-cost')!, 'Add opening holding', { units: 12, cost: 180 });
    expect(problemOf('unknown-cost')).toBeUndefined();
    expect(view().disposals.find((d) => d.name === 'Example Gifts plc')).toMatchObject({ allowableCost: 75, gain: 165 });
    await settle(problemOf('corporate-action')!, 'Add opening holding', { units: 90, cost: 900 });
    expect(problemOf('corporate-action')).toBeUndefined();
    expect(view().disposals.find((d) => d.name === 'Example Merged plc')).toMatchObject({ allowableCost: 400, gain: 300 });
  });

  it('a code of two shares, and a price that does not agree, lead to the sale itself', () => {
    const to = (p: CgtProblemView) => actionsFor(p, year, ACCOUNTS).flatMap((a) => ('to' in a ? [[a.label, a.to]] : []));
    expect(to(year.problems.find((p) => p.code === 'identity')!)[0]).toEqual(['See the sale', '/transactions?accounts=one&period=custom&from=2025-08-22&to=2025-08-22']);
    expect(to(year.problems.find((p) => p.code === 'price-gap')!)[0]).toEqual(['See the sale', '/transactions?accounts=one&period=custom&from=2025-08-20&to=2025-08-20']);
  });

  it('hides all of a note of yours, and every way a day or an amount is written in a sentence', () => {
    const data = { holdings: [], adjustments: [{ id: 'cga_000000000001', kind: 'prior_loss', taxYear: '2023/24', amountGbp: 1_200, note: NOTE, createdAt: stamp, updatedAt: stamp }] };
    const card = draw(web.RecordsCard, { data, onAdd: () => undefined, onRemoved: () => undefined });
    expect(words(card)).toContain(NOTE);
    for (const word of ['Certificate', '£5,000', '250', 'Pat', '03/05/2024', '1.5k', '2025-05-03']) expect(open(card), word).not.toContain(word);
    const own = (s: string) => parts(s).filter((p) => p.own).map((p) => p.text);
    expect(own('On 2025-05-03, 03/05/2025, 3-5-25 and 3.5.2025; 3rd May 2025, May 3, 2025, May 2025, 3 September 2025 and 3 Sept')).toEqual(['2025-05-03', '03/05/2025', '3-5-25', '3.5.2025', '3rd May 2025', 'May 3, 2025', 'May 2025', '3 September 2025', '3 Sept']);
    expect(own('1.5k units, 20K of it, 2m and 3bn')).toEqual(['1.5k', '20K', '2m', '3bn']);
    // A document's name is yours, whatever is in it; a share's in the same marks is not a figure.
    expect(own('Only the document “trades £5,000 2025-06-04 to 2025-07-01.csv” says so, of “EXA”.')).toEqual(['trades £5,000 2025-06-04 to 2025-07-01.csv']);
    expect(own('for 2024/25 and 2025-26, GB00EXAMPLE1, 18% and “EXA”')).not.toContain('2024/25');
    expect(open(draw(web.CgtText, { children: '“from_2025-05-01_to_2025-06-01.csv” was imported to Example Broker.' }))).not.toMatch(/\d/);
  });

  it('SA108 hides the day of a sale that does not say what was sold, and how many there were', () => {
    const r = taxReturn(gappy.ctx.store, '2025/26', undefined, NOW)!;
    const page = r.pages.find((p) => p.id === 'SA108')!;
    const boxes = page.boxes.map((b) => ({ ...b, state: 'missing' as const, notes: [...b.notes, `Your note: ${NOTE}`] }));
    const loose = boxes.flatMap((b) => b.trace).filter((t) => t.date === '2025-10-02');
    expect([loose.length, loose.some((t) => t.disposal)]).toEqual([2, false]);
    const q = r.questions.find((x) => x.key === 'q:capital-gains')!;
    expect(q.help).toMatch(/^Your records show \d+ disposals worth £/);
    const html = draw(web.TaxReturn, { r: { ...r, pages: [{ ...page, boxes }], questions: [q], readiness: { ready: false, blockers: [] }, checks: [] } });
    expect(words(html)).toContain('2 Oct 2025 · Sale of investment');
    const left = open(html);
    expect(left).not.toMatch(/2 Oct 2025|\d+ disposals|Certificate|£5,000 for/);
    expect(left).toContain('Sale of investment');
    // The law's own limits stay readable.
    expect(left).toContain('£50,000');
    // Whether yours are over one is not, on the page that asks for SA108.
    const first = r.pages.find((p) => p.id === 'TR2')!;
    const q7 = first.boxes.filter((b) => b.key === 'TR2:Q7').map((b) => ({ ...b, state: 'missing' as const }));
    expect(q7).toHaveLength(1);
    expect(open(draw(web.TaxReturn, { r: { ...r, pages: [{ ...first, boxes: q7 }], questions: [], readiness: { ready: false, blockers: [] }, checks: [] } }))).not.toContain(q7[0]!.basis);
  });

  it('a year with no return hides that its gains are over the exempt amount', () => {
    const sa = JSON.parse(JSON.stringify(selfAssessment(gappy.ctx.store, '2024/25'))) as SelfAssessmentResponse;
    expect([sa.taxReturn, sa.mayNeedToFile.map((m) => m.reason)]).toEqual([null, expect.arrayContaining(['Capital gains over £3,000 annual exempt amount']) as string[]]);
    const html = draw(web.TaxYear, {}, { path: '/tax/:tab', url: '/tax/self-assessment?year=2024/25', data: [[['tax-years'], ['2026/27', '2025/26', '2024/25']], [['self-assessment', '2024/25'], { ...sa, sections: [] }]] });
    expect(words(html)).toContain('Capital gains over £3,000 annual exempt amount');
    expect(open(html)).not.toMatch(/Capital gains over|annual exempt amount|this tax year/);
  });

  it('an address with no tax year in it opens the latest, and says so', () => {
    expect(['2024/25', '2024-25', '2024'].map((y) => askedYear(y, NOW))).toEqual(['2024/25', '2024/25', '2024/25']);
    expect([null, '', 'foo', '2024/26', '1990/91', '2030/31'].map((y) => askedYear(y, NOW))).toEqual([null, null, null, null, null, null]);
    const at = (url: string) => words(draw(web.TaxYear, {}, { path: '/tax/:tab', url, data: [[['tax-years'], ['2026/27', '2025/26']]] }));
    expect(at('/tax/capital-gains?year=foo')).toContain('“foo” is not a tax year Counting House has figures for, so this is 2026/27.');
    expect(at('/tax/capital-gains?year=2025/26')).not.toContain('is not a tax year');
  });

  it('says what is wrong with a record in the words of its form, before it is sent and after', async () => {
    const wrong = (kind: CgtKind, typed: Partial<RecordForm>) => {
      const made = formInput({ ...startForm({ kind }, records.holdings, ACCOUNTS), ...TYPED[kind], ...typed }, records.holdings);
      return 'errors' in made ? made.errors : {};
    };
    expect(wrong('opening_pool', { cost: 10.123 })).toEqual({ cost: 'Give pounds and pence, with no more than 2 decimal places.' });
    expect(wrong('opening_pool', { units: 1e13 })).toEqual({ units: 'That is more units than there can be.' });
    expect(wrong('opening_pool', { date: '2099-01-01' })).toEqual({ date: 'That day has not come yet.' });
    expect(wrong('stock_split', { ratioTo: 2, ratioFrom: 2 })).toHaveProperty('ratioTo');
    expect(wrong('manual_disposal', { fees: 9_999 })).toEqual({ fees: 'The costs of selling are more than it raised.' });
    expect(wrong('account_transfer', { toAccountId: 'one' })).toHaveProperty('toAccountId');
    for (const kind of KIND_LIST) expect(wrong(kind, {}), kind).toEqual({});
    // What the server says of one sent some other way names no field of its own, and no address.
    const good = { kind: 'opening_pool', instrumentKey: 'EXA', asOf: '2024-04-06', units: 1, allowableCostGbp: 90 };
    const bad: [unknown, number][] = [[{ ...good, allowableCostGbp: 10.005 }, 400], [{ ...good, asOf: '2024-02-30' }, 400], [{ ...good, isin: 'NOT' }, 400], [{ ...good, units: 0 }, 400], [{ ...good, kind: 'nothing' }, 400], [{}, 400], [[], 400], [{ kind: 'prior_loss', taxYear: '2024/26', amountGbp: 0 }, 400], [{ kind: 'stock_split', instrumentKey: 'symbol:NOPE', date: '2024-05-01', ratioFrom: 1, ratioTo: 2 }, 422], [{ kind: 'confirmed_holding', instrumentKey: 'GAP', date: '2024-05-01', units: 1, accountId: 'gone' }, 422]];
    for (const [body, status] of bad) {
      const res = await send('POST', '/cgt/adjustments', body);
      const { error } = (await res.json()) as { error: string };
      expect(res.status, error).toBe(status);
      const read = words(draw(web.RecordError, { error: new Error(error) })).replace(/^Not saved/, '');
      expect(read).not.toMatch(/[a-z][A-Z]|Gbp|finite|\/api|\bGET\b|symbol:|Invalid|expected/);
      expect(read).toMatch(/^[A-Z“].*\.$/);
    }
  });

  it('ties what is wrong with a field to it, and announces a try that failed', () => {
    const html = draw(web.RecordFields, { form: startForm({ kind: 'opening_pool' }, records.holdings, ACCOUNTS), errors: { share: 'Choose the share or fund.', date: 'Give the day.', units: 'Give a number more than 0.' }, holdings: records.holdings, accounts: ACCOUNTS.slice(0, 1), onChange: () => undefined });
    const invalid = [...html.matchAll(/<(?:input|select)\b[^>]*aria-invalid="true"[^>]*>/g)].map((m) => /aria-describedby="([^"]+)"/.exec(m[0])?.[1]);
    expect(invalid).toHaveLength(3);
    for (const id of invalid) expect(html).toMatch(new RegExp(`id="${id}"[^>]*>(?:Choose|Give) `));
    // One with nothing wrong says nothing.
    expect(draw(web.RecordFields, { form: startForm({ kind: 'opening_pool' }, [], ACCOUNTS), errors: {}, holdings: [], accounts: [], onChange: () => undefined })).not.toMatch(/aria-invalid="true"|aria-describedby/);
    expect(draw(web.FormProblems, { count: 3, tries: 1 })).toMatch(/role="alert".*3 fields to put right/);
    expect(draw(web.FormProblems, { count: 0, tries: 1 })).toBe('');
    const rate = draw(web.RateFields, { form: { currency: 'JPY', date: '2025-08-18', source: 'HMRC May 2025, for my 2,500' }, errors: { rate: 'Give a number more than 0.' }, onChange: () => undefined });
    expect(words(rate)).toContain('Pounds for one unit of JPY');
    expect(words(rate)).toContain('first dated rate for JPY');
    expect(rate).toMatch(/type="date"[^>]*value="2025-08-18"|value="2025-08-18"[^>]*type="date"/);
    expect(rate).toContain('aria-invalid="true"');
    // The rate source field is blurred in privacy mode.
    expect(rate).toMatch(/<input[^>]*class="[^"]*sensitive[^"]*"[^>]*value="HMRC May 2025, for my 2,500"|<input[^>]*value="HMRC May 2025, for my 2,500"[^>]*class="[^"]*sensitive[^"]*"/);
  });

  it('rejects out-of-range rates and non-ISO currencies on both the form and the route', async () => {
    for (const bad of [
      { currency: 'GBX', date: '2025-05-03', rate: 0.01 },
      { currency: 'ZZZ', date: '2025-05-03', rate: 0.79 },
      { currency: 'USD', date: '2025-05-03', rate: 1e-300 },
      { currency: 'USD', date: '2025-05-03', rate: 101 },
    ]) {
      const checked = rateInput({ ...bad, source: '' }, NOW);
      expect('errors' in checked, JSON.stringify(bad)).toBe(true);
      const res = await send('POST', '/exchange-rates', bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });
});

describe('what the page loads', () => {
  it('fetches the tab’s code only when it is opened, and none of the server’s schemas with it', async () => {
    const root = new URL('../src/web/', import.meta.url);
    const page = await readFile(new URL('pages/TaxYear.tsx', root), 'utf8');
    expect(page).toContain("lazy(() => import('../components/CgtPanel'))");
    expect(page).not.toMatch(/from '\.\.\/components\/CgtPanel'/);
    const files = ['components/CgtPanel.tsx', ...(await readdir(new URL('components/cgt/', root))).map((f) => `components/cgt/${f}`)];
    expect(files.length).toBeGreaterThan(6);
    for (const f of files) {
      const source = await readFile(new URL(f, root), 'utf8');
      expect(source, f).not.toMatch(/from 'zod'|^import (?!type)[^;]*shared\/(?:schema|trades)'/m);
      expect(source, f).not.toMatch(/transition-all|https?:\/\//);
    }
  });
});

/** A record's kind is a key of every list of them: TypeScript checks it here. */
const _every: Record<CgtAdjustment['kind'], unknown> = KINDS;
