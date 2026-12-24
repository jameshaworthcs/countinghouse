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
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import { cgtHoldings, cgtView } from '../src/server/analytics/cgt';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { CgtAdjustmentsResponse, CgtProblemView, CgtResponse, TaxReturnView } from '../src/shared/api';
import { ACCOUNT_TYPE_META } from '../src/shared/accounts';
import { CGT_PROBLEMS } from '../src/shared/cgt';
import { sumMoney } from '../src/shared/money';
import { CgtAdjustmentInputSchema, ResearchSchema, type Account, type AccountType, type CgtAdjustment, type HoldingsSnapshot, type Trade, type Transaction } from '../src/shared/schema';
import { isCgtAccount } from '../src/shared/trades';
import { parseTaxYear } from '../src/shared/uk';
import { actionsFor, PROBLEM_TITLES } from '../src/web/components/cgt/actions';
import { formInput, KIND_GROUPS, KINDS, OTHER, startForm, taxable, type CgtKind, type RecordForm } from '../src/web/components/cgt/kinds';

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
};
const KIND_LIST = Object.keys(KINDS) as CgtKind[];

let dir: string;
let app: App;
let views: Record<'2024/25' | '2025/26' | '2026/27', CgtResponse>;
let empty: CgtResponse;
let records: CgtAdjustmentsResponse;
let ret: TaxReturnView;
const posted: [CgtKind, number, string][] = [];
const web = {} as Record<'CgtView' | 'Matching' | 'PoolHistory' | 'RecordFields' | 'RecordError' | 'TaxReturn' | 'CgtText' | 'Prefs' | 'Data', Any>;
let parts: (text: string) => { text: string; own: boolean }[];

const call = (method: string, url: string, body?: unknown) => app.app.request(`http://127.0.0.1/api${url}`, { method, headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
  const module = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, Any>;
  const [panel, trace, forms, text, back, prefs, data] = await Promise.all([module('components/CgtPanel.tsx'), module('components/cgt/Trace.tsx'), module('components/cgt/Records.tsx'), module('components/cgt/text.tsx'), module('components/TaxReturn.tsx'), module('lib/prefs.tsx'), module('lib/data.tsx')]);
  Object.assign(web, { CgtView: panel.CgtView, Matching: trace.Matching, PoolHistory: trace.PoolHistory, RecordFields: forms.RecordFields, RecordError: forms.RecordError, CgtText: text.CgtText, TaxReturn: back.TaxReturn, Prefs: prefs.PrefsProvider, Data: data.DataProvider });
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
function draw(component: Any, props: Record<string, unknown>): string {
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: ACCOUNTS, categories: [], institutions: [], earmarks: [] });
  client.setQueryData(['company-accounts'], []);
  const wrap = (c: Any, p: Record<string, unknown>, child: ReactNode) => createElement(c, p, child);
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, wrap(web.Prefs, {}, wrap(web.Data, { fallback: 'loading' }, createElement(component, props))))));
}
const panel = (v: CgtResponse, r: CgtAdjustmentsResponse = records) => draw(web.CgtView, { v, records: r, onAdd: () => undefined });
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

describe('what settles each check', () => {
  const problem = (code: CgtProblemView['code'], text = 'x', key: string | null = WIDGETS.isin): CgtProblemView => ({ code, text, effect: 'check', ...(key ? { key } : {}) });
  const labels = (p: CgtProblemView) => actionsFor(p, views['2025/26'], ACCOUNTS).map((a) => a.label);

  it('has words for every problem there can be, and a way out of each that you can settle', () => {
    expect(Object.keys(PROBLEM_TITLES).sort()).toEqual([...CGT_PROBLEMS].sort());
    expect(labels(problem('missing-cost'))[0]).toBe('Add opening holding');
    expect(labels(problem('unknown-cost'))).toEqual(['Add opening holding']);
    expect(labels(problem('corporate-action'))).toEqual(['Add opening holding']);
    expect(labels(problem('split-ratio'))).toEqual(['Record split']);
    expect(labels(problem('split-not-recorded'))[0]).toBe('Record split');
    expect(labels(problem('possible-move'))).toEqual(['Confirm transfer', 'Add manual disposal']);
    expect(labels(problem('missing-disposal'))).toEqual(['Add manual disposal', 'Confirm transfer', 'Confirm holding']);
    expect(labels(problem('units-mismatch'))).toEqual(['Confirm transfer', 'Add opening holding', 'Confirm holding']);
    expect(labels(problem('not-covered', 'x', null))[0]).toBe('Open Data health');
    expect(labels(problem('stated-cost'))).toEqual(['See your records']);
    expect(labels(problem('window-open', 'confirm in Settings → Data health'))).toEqual(['Open Data health']);
    // Time alone, or a contract note, settles these.
    for (const code of ['window-open', 'price-gap'] as const) expect(labels(problem(code))).toEqual([]);
  });

  it('links only to pages and tabs there are', async () => {
    const settings = await readFile(new URL('../src/web/pages/Settings.tsx', import.meta.url), 'utf8');
    const to = CGT_PROBLEMS.flatMap((code) => [problem(code), problem(code, 'Data health', null)]).flatMap((p) => actionsFor(p, views['2025/26'], ACCOUNTS)).flatMap((a) => ('to' in a ? [a.to] : []));
    expect(to.length).toBeGreaterThan(4);
    for (const link of new Set(to)) {
      const [page, tab] = link.split('#');
      expect(['/settings', '/import']).toContain(page);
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
