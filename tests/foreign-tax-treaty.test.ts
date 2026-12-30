// Foreign tax on dividends, held to what the country's tax treaty with the UK allows (docs/FORMULAS.md §20,
// "The treaty rate"): column C and the relief take the lower of the two, and the rest is said to be reclaimed
// abroad. Every figure is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import fc from 'fast-check';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import { decodeScenario, emptyTaxInputs, encodeScenario, taxOutcome, type TaxInputs } from '../src/shared/planning';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { computeTax } from '../src/shared/taxcalc';
import { parseTaxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-11-25';
const YEAR = '2025/26';
const ty = parseTaxYear(YEAR)!;
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const acct = (id: string, extra: Partial<Account> = {}): Account => ({ id, name: id, type: 'gia', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: ty.start, createdAt: stamp, updatedAt: stamp, ...extra });
/** A dividend with the tax taken off it, both given before they are netted: £1,000 with £300 off is paid in as £700. */
const dividend = (isin: string, gross: number, tax: number, extra: Partial<Transaction> = {}): Transaction => ({
  id: `tx_${hex()}`,
  accountId: 'broker',
  date: '2025-07-01',
  amount: Math.round((gross - tax) * 100) / 100,
  currency: 'GBP',
  category: 'investment-income',
  description: `Dividend · ${isin}`,
  raw: { Action: 'Dividend (Dividend)', ISIN: isin, 'Withholding tax': String(tax), 'Currency (Withholding tax)': 'GBP' },
  source: {},
  ...extra,
});
/** One paid in dollars, which have no rate, with its tax printed in pounds. */
const inDollars = (paid: number, tax: number) => dividend(US, 0, 0, { accountId: 'dollars', currency: 'USD', amount: paid, raw: { ...dividend(US, 0, tax).raw } });
const p60 = (kind: Figure['kind'], amount: number): Figure => ({ id: `fig_${hex()}`, kind, label: 'P60', amount, currency: 'GBP', taxYear: YEAR, payer: 'Example Ltd', periodStart: ty.start, periodEnd: ty.end, source: {}, createdAt: stamp });
const [US, DE, CA, JP] = ['US0000000002', 'DE0000000009', 'CA0000000004', 'JP0000000006'];
const RATE = 'q:treaty-rate:USA';

let dir: string;
let app: App;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-treaty-'));
  app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  store = app.ctx.store;
  await store.setAccounts([acct('broker')]);
  // Higher-rate pay, so the UK tax on a dividend (33.75%) is more than any tax here taken off it.
  await store.addFigures([p60('gross_pay', 70_000), p60('tax_deducted', 15_432)], 'test');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const add = (...rows: Transaction[]) => store.addTransactions(rows, 'test');
const ret = () => taxReturn(store, YEAR, undefined, NOW)!;
const box = (key: string) => ret().pages.flatMap((p) => p.boxes).find((b) => b.key === key)!;
const relief = () => 0 - (ret().calculation.reducers.find((r) => r.id === 'foreign-tax-credit')?.tax ?? 0);
const question = (key = RATE) => ret().questions.find((q) => q.key === key);
const blocked = () => ret().readiness.blockers.map((b) => b.key);
const send = async (key: string, value: unknown) => (await app.app.request('http://127.0.0.1/api/self-assessment/entry', { method: 'PUT', headers: { host: '127.0.0.1', 'x-finance-csrf': '1', 'content-type': 'application/json' }, body: JSON.stringify({ taxYear: YEAR, key, ...(value === undefined ? { clear: true } : { value }) }) })).status;
const csv = async () => (await app.app.request(`http://localhost/api/self-assessment?taxYear=${YEAR}&format=csv`, { headers: { host: 'localhost' } })).text();
const put = async (key: string, value: unknown) => expect(await send(key, value), key).toBe(200);

describe('foreign tax over the treaty rate', () => {
  it('£300 taken off £1,000 of US dividends gives £150 in column C and £150 of relief, with £150 to reclaim', async () => {
    await add(dividend(US, 1000, 300));
    expect(box('SA106:USA:B')).toMatchObject({ value: 1000 });
    expect(box('SA106:USA:C')).toMatchObject({ value: 150, entered: '150.00', state: 'check' });
    expect(box('SA106:USA:C').check).toMatch(/£300\.00 was taken off.*£150\.00/);
    expect([box('SA106:USA:F').value, box('SA106:2').value, relief()]).toEqual([1000, 150, 150]);
    expect(ret().foreignTax).toEqual([{ row: 'USA', country: 'USA', rate: 15, assumed: true, takenOff: 300, allowed: 150, claimed: 150, over: 150 }]);
  });

  it('has you check the 15% it assumes, once', async () => {
    await add(dividend(US, 1000, 300));
    expect(question()).toMatchObject({ state: 'inferred', answer: '15', inferred: { answer: '15', assumed: true } });
    expect(blocked()).toContain('SA106:USA:C');
    await put(RATE, '15');
    expect(box('SA106:USA:C')).toMatchObject({ value: 150, state: 'records' });
    expect(box('SA106:USA:C').basis).toMatch(/£300\.00.*£150\.00/);
    expect(blocked()).not.toContain('SA106:USA:C');
    expect(ret().foreignTax).toMatchObject([{ assumed: false, over: 150 }]);
  });

  it.each([[150, 1000], [100, 1000], [0.01, 700]])('leaves £%d taken off £%d as it is, with nothing to check', async (tax, gross) => {
    await add(dividend(US, gross, tax));
    expect(box('SA106:USA:C')).toMatchObject({ value: tax, state: 'records' });
    expect(blocked()).not.toContain('SA106:USA:C');
    expect(ret().foreignTax).toMatchObject([{ takenOff: tax, claimed: tax, over: 0 }]);
  });

  it('takes no penny of rounding for tax over the rate', async () => {
    // 15% of £33.31 is £4.9965, and of $11.10 £1.665: each was rounded up before it reached here.
    await add(...Array.from({ length: 40 }, () => dividend(US, 33.31, 5)), dividend(US, 11.1, 1.67));
    expect(box('SA106:USA:C')).toMatchObject({ value: 201.67, state: 'records' });
  });

  it.each([['10', 100], ['12.5', 125], ['20', 200], ['25', 250], ['0', null], ['all', 300]] as const)('at %s, your rate for the country, column C is £%s', async (rate, c) => {
    // The UK dividend uses the £500 allowance, so £337.50 of UK tax is on the US one: more than any of these.
    await add(dividend(US, 1000, 300), dividend('GB0000000009', 600, 0));
    await put(RATE, rate);
    expect(box('SA106:USA:C')).toMatchObject({ value: c, state: c === null ? 'nil' : 'records' });
    expect([box('SA106:USA:F').value, relief()]).toEqual([1000, c ?? 0]);
    expect(ret().foreignTax).toMatchObject([{ rate: rate === 'all' ? null : Number(rate), assumed: false, takenOff: 300, claimed: c ?? 0, over: 300 - (c ?? 0) }]);
    await send(RATE, undefined);
    expect(box('SA106:USA:C')).toMatchObject({ value: 150, state: 'check' });
  });

  it('takes only a rate it lists, for a country with tax taken off', async () => {
    await add(dividend(US, 1000, 300), dividend(CA, 500, 0));
    expect([await send(RATE, '14'), await send(RATE, 15), await send(RATE, null), await send('q:treaty-rate:CAN', '15')]).toEqual([400, 400, 400, 400]);
  });

  it('holds each dividend to the rate, so one with no tax makes no room for another', async () => {
    await add(dividend(US, 1000, 300), dividend('US0000000010', 1000, 0));
    expect(box('SA106:USA:C')).toMatchObject({ value: 150 });
    expect(ret().foreignTax).toMatchObject([{ takenOff: 300, over: 150 }]);
  });

  it('works out your half of a joint account’s', async () => {
    await store.setAccounts([acct('broker', { ownershipShare: 0.5 })]);
    await add(dividend(US, 2000, 600));
    expect(ret().foreignTax).toMatchObject([{ takenOff: 300, claimed: 150, over: 150 }]);
  });

  it('takes the capped tax, not all of it, off the dividends when you do not claim the relief', async () => {
    await add(dividend(US, 1000, 300));
    await put('SA106:USA:E', false);
    expect([box('SA106:USA:F').value, relief()]).toEqual([850, 0]);
  });

  it('follows a smaller column B of yours, and leaves a column C of yours alone, saying when it is over', async () => {
    await add(dividend(US, 1000, 300));
    await put('SA106:USA:B', 800);
    expect(box('SA106:USA:C')).toMatchObject({ value: 120 });
    await put('SA106:USA:C', 300);
    expect(box('SA106:USA:C')).toMatchObject({ value: 300, state: 'yours', fromRecords: 120 });
    expect(box('SA106:USA:C').notes.join(' ')).toContain('more than 15% of column B (£120.00)');
    await put('SA106:USA:C', 110);
    expect(box('SA106:USA:C').notes).toEqual([]);
  });

  it('does not say what is over while some of the country’s dividends are in none of the boxes', async () => {
    await store.setAccounts([acct('broker'), acct('dollars', { currency: 'USD' })]);
    await add(dividend(US, 1000, 300), dividend(US, 400, 60, { accountId: 'dollars', currency: 'USD', raw: { ...dividend(US, 400, 60).raw, 'Currency (Withholding tax)': 'USD' } }));
    expect(ret().foreignTax).toMatchObject([{ takenOff: 300, over: null }]);
    expect(blocked()).toContain('currency:dividends:USA:USD');
  });

  describe('with a dividend in a currency with no rate, and its tax in pounds', () => {
    beforeEach(() => store.setAccounts([acct('broker'), acct('dollars', { currency: 'USD' })]));

    it('gives that dividend only the room your column B leaves the others', async () => {
      await add(dividend(US, 1000, 100), inDollars(700, 300));
      await put(RATE, '15');
      await put('SA106:USA:B', 2000);
      // £100 of the first, within its £150, and £150 of the £1,000 that is the other's.
      expect(box('SA106:USA:C')).toMatchObject({ value: 250, state: 'records' });
      expect(ret().foreignTax).toMatchObject([{ takenOff: 400, claimed: 250, over: 150 }]);
      expect(blocked().filter((k) => k.includes('USA'))).toEqual([]);
      // Nothing is left for it when column B is the first alone.
      await put('SA106:USA:B', 1000);
      expect(box('SA106:USA:C')).toMatchObject({ value: 100 });
      await put('SA106:USA:B', 500);
      expect(box('SA106:USA:C')).toMatchObject({ value: 75 });
    });

    it('credits nothing at 0%, whatever the dividend comes to', async () => {
      await add(inDollars(765, 135));
      expect(box('SA106:USA:C')).toMatchObject({ value: 135 });
      await put(RATE, '0');
      expect(box('SA106:USA:C')).toMatchObject({ value: null, state: 'nil' });
      expect([box('SA106:USA:E').value, relief()]).toEqual([null, 0]);
      expect(ret().foreignTax).toMatchObject([{ rate: 0, takenOff: 135, claimed: 0, over: 135 }]);
    });
  });

  it.each([0, 0.01])('credits nothing with £%d in column B', async (b) => {
    await add(dividend(US, 1000, 300));
    await put('SA106:USA:B', b);
    expect(box('SA106:USA:C')).toMatchObject({ value: null });
    expect([box('SA106:USA:E').value, relief()]).toEqual([null, 0]);
  });

  it('names the country column A does, and keeps the rate you gave under the row it is of', async () => {
    await add(dividend(US, 1000, 300));
    await put('SA106:USA:A', 'TWN');
    expect(question()!.text).toContain('TWN’s tax treaty');
    expect([question()!.help, box('SA106:USA:C').basis, box('SA106:USA:C').check, ret().foreignTax![0]!.country].map((x) => [x!.includes('TWN'), x!.includes('USA')])).toEqual(Array.from({ length: 4 }, () => [true, false]));
    expect(await csv()).toContain('\nTWN,15% (assumed),300.00,150.00,150.00,150.00');
    await put(RATE, '10');
    expect(ret().foreignTax).toMatchObject([{ row: 'USA', country: 'TWN', rate: 10, assumed: false, claimed: 100 }]);
    await send('SA106:USA:A', undefined);
    expect(ret().foreignTax).toMatchObject([{ country: 'USA', rate: 10, assumed: false, claimed: 100 }]);
    expect(question()).toMatchObject({ answer: '10', state: 'answered' });
  });

  it('says where to give a dividend with no rate by the country column A names', async () => {
    await store.setAccounts([acct('dollars', { currency: 'USD' })]);
    await add(inDollars(765, 135));
    await put('SA106:USA:A', 'TWN');
    const said = ret().readiness.blockers.map((b) => b.text).join(' ');
    expect(said).toContain('column B for TWN on the Foreign page');
    expect(said).not.toContain('USA');
  });

  it('leaves nothing to reclaim of tax your own column C takes, and still says it is over the rate', async () => {
    await add(dividend(US, 1000, 300));
    await put('SA106:USA:C', 300);
    expect(ret().foreignTax).toMatchObject([{ takenOff: 300, allowed: 150, claimed: 300, over: 0 }]);
    expect(await csv()).toContain('\nUSA,15% (assumed),300.00,150.00,300.00,0.00');
    expect(box('SA106:USA:C').notes.join(' ')).toContain('(£150.00), the most tax treaties allow');
    await put('SA106:USA:C', 200);
    expect(ret().foreignTax).toMatchObject([{ claimed: 200, over: 100 }]);
  });

  it('asks the rate of a country whose tax is only in your own column C', async () => {
    await add(dividend(US, 1000, 0));
    expect(question()).toBeUndefined();
    await put('SA106:USA:C', 200);
    expect(box('SA106:USA:C').notes.join(' ')).toContain('more than 15% of column B');
    expect(question()).toMatchObject({ state: 'inferred', answer: '15' });
    await put(RATE, '20');
    expect(box('SA106:USA:C')).toMatchObject({ value: 200, notes: [] });
  });

  it('keeps small dividends on the Income page as they are: their tax is no credit', async () => {
    await add(dividend(US, 100, 30));
    expect([box('TR3:6').value, box('TR3:7').value]).toEqual([70, 30]);
    expect(ret().foreignTax).toBeUndefined();
    expect(question()).toBeUndefined();
  });
});

describe('several countries', () => {
  it('each at its own rate, and the relief is worked out from what each may claim', async () => {
    await add(dividend(US, 1000, 300), dividend(DE, 1000, 263.75), dividend(CA, 2000, 300), dividend(JP, 1000, 150));
    await put('q:treaty-rate:JPN', '10');
    const c = Object.fromEntries(['USA', 'DEU', 'CAN', 'JPN'].map((k) => [k, box(`SA106:${k}:C`).value]));
    expect(c).toEqual({ USA: 150, DEU: 150, CAN: 300, JPN: 100 });
    expect(relief()).toBe(700);
    expect(Object.fromEntries(ret().foreignTax!.map((r) => [r.country, r.over]))).toEqual({ USA: 150, DEU: 113.75, CAN: 0, JPN: 50 });
    // Only the two an assumed rate holds back are to check.
    expect(blocked().filter((k) => k.endsWith(':C')).sort()).toEqual(['SA106:DEU:C', 'SA106:USA:C']);
  });

  it('the relief is still at most the UK tax on them, taken source by source', async () => {
    // Basic-rate pay: 8.75% on the dividends over the £500 allowance is less than 15% of them.
    await add(dividend(US, 1000, 300), dividend(CA, 2000, 100));
    await put(`${ret().pages.find((p) => p.id === 'SA102')!.keyPrefix}:1`, 30_000);
    const same = computeTax({ ty, nonSavings: { employment: 30_000 }, savings: 0, dividends: 3000, foreignDividends: [{ label: 'CAN', amount: 2000, taxTaken: 100 }, { label: 'USA', amount: 1000, taxTaken: 150 }] });
    expect(relief()).toBe(-same.reducers.find((r) => r.id === 'foreign-tax-credit')!.tax!);
    expect(relief()).toBeLessThan(250);
  });
});

it('column C is never over the tax taken off nor, but for rounding, the rate; and the two parts add up', async () => {
  const pence = (max: number) => fc.integer({ min: 0, max });
  await fc.assert(
    fc.asyncProperty(fc.array(fc.record({ gross: fc.integer({ min: 60_000, max: 900_000 }), share: pence(45) }), { minLength: 1, maxLength: 5 }), fc.constantFrom(undefined, '0', '5', '10', '12.5', '15', '20', '25', 'all'), async (list, rate) => {
      await store.deleteTransactions(store.transactions('broker').map((t) => t.id), 'test');
      await add(...list.map(({ gross, share }) => dividend(US, gross / 100, Math.round((gross * share) / 100) / 100)));
      await store.setReturns([{ id: '2025-26', taxYear: YEAR, entries: rate ? { [RATE]: { value: rate, updatedAt: stamp } } : {}, updatedAt: stamp }]);
      const c = Math.round(((box('SA106:USA:C').value as number | null) ?? 0) * 100);
      const tax = list.reduce((s, x) => s + Math.round((x.gross * x.share) / 100), 0);
      const gross = list.reduce((s, x) => s + x.gross, 0);
      expect(c).toBeLessThanOrEqual(tax);
      if (rate !== 'all') expect(c).toBeLessThanOrEqual((gross * Number(rate ?? 15)) / 100 + 1.5 * list.length);
      const [row] = ret().foreignTax ?? [];
      if (tax) expect(Math.round((row!.allowed + row!.over!) * 100)).toBe(tax);
      else expect(row).toBeUndefined();
    }),
    { numRuns: 25 },
  );
});

describe('a planned year', () => {
  const planned = () => {
    const engine = new BalanceEngine(store);
    return planningDefaults(store, engine, { allowances: (y) => allowances(store, y, NOW, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, NOW).inputs.tax;
  };
  /** What the dividends add to take-home at a level of pay. */
  const added = (i: TaxInputs, pay: number) => Math.round((taxOutcome({ ...i, pay }).takeHome - taxOutcome({ ...i, pay, foreignDividends: 0, foreignTax: 0 }).takeHome) * 100) / 100;

  it('starts from the tax taken off, and what of it a return would credit', async () => {
    await add(dividend(US, 1000, 300), dividend(CA, 1000, 150));
    expect(planned()).toMatchObject({ foreignDividends: 2000, foreignTax: 450, foreignTaxCredit: 300 });
    await put(RATE, 'all');
    expect(planned()).toMatchObject({ foreignTax: 450, foreignTaxCredit: null });
  });

  // £500 over the allowance: £53.75 of UK tax at the basic rate, all of it credited; £178.75 at the higher, with £150 credited.
  it.each([[30_000, 700], [70_000, 671.25]])('at £%d of pay, £1,000 with £300 taken off adds £%d: what waits to be reclaimed is not yet yours', async (pay, more) => {
    await add(dividend(US, 1000, 300));
    expect(planned().taxYear).toBe(2026);
    expect(added(planned(), pay)).toBe(more);
  });

  it('credits nothing at 0%, though no dividend has a rate to be in pounds at', async () => {
    await store.setAccounts([acct('broker'), acct('dollars', { currency: 'USD' })]);
    await add(inDollars(765, 135));
    expect(planned()).toMatchObject({ foreignTax: 135 });
    await put(RATE, '0');
    expect(planned()).toMatchObject({ foreignTax: 135, foreignTaxCredit: 0 });
  });

  it('credits all the tax you enter until you say how much, and never more than was taken off', () => {
    const base = { ...emptyTaxInputs(2026), foreignDividends: 1000, foreignTax: 150 };
    expect(added(base, 70_000)).toBe(821.25);
    expect(added({ ...base, foreignTaxCredit: 100 }, 70_000)).toBe(771.25);
    expect(added({ ...base, foreignTaxCredit: 400 }, 70_000)).toBe(821.25);
  });

  it('keeps both in a link, and one from before they were two still opens', () => {
    const yours = { ...emptyTaxInputs(2026), foreignDividends: 1000, foreignTax: 300, foreignTaxCredit: 150 };
    const all = { ...yours, foreignTaxCredit: null };
    for (const i of [yours, all, { ...yours, foreignTaxCredit: 0 }])
      for (const start of [emptyTaxInputs(2026), yours, all]) {
        expect(decodeScenario('tax', encodeScenario('tax', i), start)).toEqual(i);
        expect(decodeScenario('tax', encodeScenario('tax', i, start), start)).toEqual(i);
      }
    expect(decodeScenario('tax', new URLSearchParams('tab=tax&fdiv=1000&ftax=300'), emptyTaxInputs(2026))).toMatchObject({ foreignTax: 300, foreignTaxCredit: null });
  });
});

it('the CSV gives the tax taken off, what is claimed and what is over the rate', async () => {
  await add(dividend(US, 1000, 300), dividend(CA, 1000, 100), dividend(DE, 1000, 200));
  await put('q:treaty-rate:DEU', 'all');
  const part = (await csv()).split('\n\n').find((s) => s.startsWith('country,'))!;
  expect(part.split('\n')).toEqual([
    'country,treaty rate,foreign tax taken off,most the treaty allows,in column C,not in column C: reclaim what is over the treaty rate from that country',
    'CAN,15% (assumed),100.00,100.00,100.00,0.00',
    'DEU,No limit,200.00,200.00,200.00,0.00',
    'USA,15% (assumed),300.00,150.00,150.00,150.00',
  ]);
});

describe('on the page', () => {
  const draw = async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
    const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, ComponentType<Record<string, unknown>>>>;
    const [TaxReturn, Prefs] = [(await web('components/TaxReturn.tsx')).TaxReturn!, (await web('lib/prefs.tsx')).PrefsProvider!];
    return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client: new QueryClient() }, createElement(Prefs, null, createElement(TaxReturn, { r: ret() })))));
  };
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('shows all three amounts without opening a box, and the assumed rate as assumed', async () => {
    await add(dividend(US, 1000, 300));
    const html = await draw();
    const table = html.split('Foreign tax taken off, and what you can claim')[1]!.split('</table>')[0]!;
    expect(text(table)).toMatch(/USA 15% \(assumed\) £300\.00 £150\.00 £150\.00/);
    expect(text(html)).toContain('Assumed: 15%');
    expect(text(html)).not.toContain('From your records: 15%');
  });

  it('hides every one of them in privacy mode, the rate apart', async () => {
    await add(dividend(US, 1234.56, 345.67));
    const html = await draw();
    // What privacy mode blurs is taken out: what is left is what it leaves readable.
    let left = html;
    for (let was = ''; was !== left; ) {
      was = left;
      left = left.replace(/<(\w+)[^>]*class="[^"]*\bsensitive\b[^"]*"[^>]*>[^<]*<\/\1>/g, '');
    }
    for (const amount of ['1,234.56', '1234.56', '345.67', '185.18', '160.49']) expect(text(left), amount).not.toContain(amount);
    expect(text(html)).toContain('345.67');
    expect(text(left)).toContain('15% (assumed)');
  });
});
