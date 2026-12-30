// Settings → Tax documents shows a figure whose document gives its days and no tax year: the return counts it by the
// day it ends (docs/FORMULAS.md §11), so the page it is checked on has it too. Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { taxDocuments } from '../src/server/analytics/taxdocuments';
import { taxReturn } from '../src/server/analytics/taxreturn';
import { figureId } from '../src/server/ids';
import { Store } from '../src/server/store';
import type { Account, Figure } from '../src/shared/schema';

const stamp = '2026-06-01T09:00:00+01:00';
const NOW = '2026-11-25';
const fig = (kind: Figure['kind'], amount: number, label: string, extra: Partial<Figure> = {}): Figure => ({ id: figureId(kind, amount, extra.periodEnd ?? '', '', label, 'test'), kind, label, amount, currency: 'GBP', source: {}, createdAt: stamp, ...extra });

// Both statements run to 31 March, so neither is the tax year's by name.
const INTEREST = fig('interest_paid', 1_240.5, 'Gross interest', { accountId: 'saver', payer: 'Example Savings', periodStart: '2025-04-07', periodEnd: '2026-03-31' });
const BENEFIT = fig('benefit_in_kind', 310, 'Medical cover', { payer: 'Oak Fabrication Ltd', date: '2025-04-06' });
const EARLIER = fig('interest_paid', 99, 'Interest before', { accountId: 'saver', payer: 'Example Savings', periodStart: '2024-04-06', periodEnd: '2025-04-05' });
/** A provider's total since the account opened, a pension's forecast, and work not paid yet: of no tax year. */
const SINCE_START = fig('pension_contribution_employee', 5_000, 'Paid in to date', { date: '2025-09-01' });
const FORECAST = fig('pension_income_forecast', 8_000, 'Yearly pension forecast', { date: '2025-09-01' });
const EARNED = fig('earned_pay', 700, 'August work', { payer: 'Oak Fabrication Ltd', periodStart: '2025-08-01', periodEnd: '2025-08-31' });

describe('a figure with days and no tax year', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-tax-documents-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([{ id: 'saver', name: 'Example Saver', type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2020-01-01', createdAt: stamp, updatedAt: stamp } satisfies Account]);
    await store.addFigures([INTEREST, BENEFIT, EARLIER, SINCE_START, FORECAST, EARNED], 'test: figures');
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const replace = async (figures: Figure[]) => {
    for (const f of [...store.figures]) await store.deleteFigure(f.id, 'test: clear');
    await store.addFigures(figures, 'test: figures');
  };

  it('is listed in the year the return counts it in, by the day it ends', () => {
    expect(taxReturn(store, '2025/26', undefined, NOW)!.pages.flatMap((p) => p.boxes).find((b) => b.key === 'TR3:2')!.value).toBe(1_240.5);
    const other = (year: string) => taxDocuments(store, year, NOW).other.map((g) => [g.kind, g.total, g.figures.map((f) => f.id)]);
    expect(other('2025/26')).toEqual([
      ['benefit_in_kind', 310, [BENEFIT.id]],
      ['interest_paid', 1_240.5, [INTEREST.id]],
    ]);
    expect(other('2024/25')).toEqual([['interest_paid', 99, [EARLIER.id]]]);
  });

  describe('beside another figure of the same money', () => {
    const DAYS = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
    const saver = { accountId: 'saver', payer: 'Example Savings' };
    const group = async (kind: Figure['kind'], figures: Figure[]) => {
      await replace(figures);
      const g = taxDocuments(store, '2025/26', NOW).other.find((x) => x.kind === kind)!;
      // All of them are listed, so a copy can be taken away.
      expect(g.figures.map((f) => f.id).sort()).toEqual(figures.map((f) => f.id).sort());
      const box = taxReturn(store, '2025/26', undefined, NOW)!.pages.flatMap((p) => p.boxes).find((b) => b.key === (kind === 'interest_paid' ? 'TR3:2' : 'TR3:4'))!;
      return { total: g.total, box: box.value, out: g.figures.flatMap((f) => (f.notInTotal ? [[f.id, f.notInTotal]] : [])) };
    };
    const COPY = expect.stringContaining('copy of another figure here') as string;

    it('is in the total once: a certificate that names the year, and a copy with only its days', async () => {
      const [named, copy] = [fig('interest_paid', 120, 'Certificate', { ...saver, taxYear: '2025/26' }), fig('interest_paid', 120, 'Certificate copy', { ...saver, ...DAYS })];
      expect(await group('interest_paid', [named, copy])).toEqual({ total: 120, box: 120, out: [[copy.id, COPY]] });
    });

    it('is in the total once: a voucher with its day, with and without the year', async () => {
      const [named, copy] = [{ taxYear: '2025/26' }, {}].map((x, i) => fig('dividends_paid', 300, `Voucher ${i}`, { payer: 'Example Widgets plc', date: '2025-07-01', ...x })) as [Figure, Figure];
      expect(await group('dividends_paid', [named, copy])).toEqual({ total: 300, box: 300, out: [[copy.id, COPY]] });
    });

    it('is out of the total when its days are in the year’s certificate', async () => {
      const [year, quarter] = [fig('interest_paid', 120, 'Certificate', { ...saver, taxYear: '2025/26' }), fig('interest_paid', 30, 'Quarter', { ...saver, periodStart: '2025-07-01', periodEnd: '2025-09-30' })];
      expect(await group('interest_paid', [year, quarter])).toEqual({ total: 120, box: 120, out: [[quarter.id, expect.stringContaining('its days are also in another document’s') as string]] });
    });

    it('is in the total once when both have only their days', async () => {
      const both = [1, 2].map((i) => fig('interest_paid', 120, `Certificate ${i}`, { ...saver, ...DAYS }));
      const g = await group('interest_paid', both);
      expect(g).toMatchObject({ total: 120, box: 120, out: [[expect.any(String), COPY]] });
      expect(g.out).toHaveLength(1);
    });

    it('is in the total when it comes to its account’s own payments, which the return counts', async () => {
      await store.addTransactions([{ id: 'tx_00000000000000a1', accountId: 'saver', date: '2025-12-01', amount: 120, currency: 'GBP', description: 'INTEREST', category: 'interest', source: {} }], 'test');
      expect(await group('interest_paid', [fig('interest_paid', 120, 'Certificate', { ...saver, ...DAYS })])).toEqual({ total: 120, box: 120, out: [] });
    });

    it('is told the same way for figures the return does not take from here: ISA interest, a pension, a benefit', async () => {
      await store.setAccounts([...store.accounts, { ...store.accounts[0]!, id: 'isa', name: 'Example ISA', type: 'cash_isa' }]);
      const total = async (figures: Figure[]) => {
        await replace(figures);
        const g = taxDocuments(store, '2025/26', NOW).other[0]!;
        return [g.total, g.figures.filter((f) => f.notInTotal).length];
      };
      const isa = { accountId: 'isa', payer: 'Example Savings' };
      expect(await total([fig('interest_paid', 50, 'ISA', { ...isa, taxYear: '2025/26' }), fig('interest_paid', 50, 'ISA copy', { ...isa, ...DAYS })])).toEqual([50, 1]);
      const pension = { payer: 'Example Pensions' };
      expect(await total([fig('pension_contribution_employee', 800, 'Paid', { ...pension, taxYear: '2025/26' }), fig('pension_contribution_employee', 200, 'Quarter', { ...pension, periodStart: '2025-07-01', periodEnd: '2025-09-30' })])).toEqual([800, 1]);
      const oak = { payer: 'Oak Fabrication Ltd' };
      expect(await total([fig('benefit_in_kind', 310, 'Medical cover', { ...oak, taxYear: '2025/26' }), fig('benefit_in_kind', 310, 'Medical cover', { ...oak, id: 'fig_00000000000000c0', date: '2026-04-05' })])).toEqual([310, 1]);
      // Two benefits, though of one amount and day, are two; and so are two quarters.
      expect(await total([fig('benefit_in_kind', 310, 'Medical cover', { ...oak, date: '2026-04-05' }), fig('benefit_in_kind', 310, 'Gym', { ...oak, date: '2026-04-05' })])).toEqual([620, 0]);
      expect(await total([fig('pension_tax_relief', 50, 'Q1', { ...pension, periodStart: '2025-04-06', periodEnd: '2025-06-30' }), fig('pension_tax_relief', 50, 'Q2', { ...pension, periodStart: '2025-07-01', periodEnd: '2025-09-30' })])).toEqual([100, 0]);
    });
  });

  it('has its year to choose', () => {
    expect(taxDocuments(store, undefined, NOW).years).toEqual(['2026/27', '2025/26', '2024/25']);
  });

  it('is among every figure stored for the year, where it can be taken away', async () => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
    // By name at run time: the web app is type-checked by its own project (tsconfig.web.json).
    const web = (file: string) => import(/* @vite-ignore */ `../src/web/${file}`) as Promise<Record<string, unknown>>;
    const [Settings, Data, Prefs] = [(await web('pages/Settings.tsx')).default, (await web('lib/data.tsx')).DataProvider, (await web('lib/prefs.tsx')).PrefsProvider] as ComponentType<Record<string, unknown>>[];
    const client = new QueryClient();
    client.setQueryData(['bootstrap'], { accounts: store.accounts, categories: [], institutions: [], earmarks: [] });
    client.setQueryData(['tax-documents', ''], { ...taxDocuments(store, '2025/26', NOW), jobs: [], other: [] });
    client.setQueryData(['figures'], store.figures);
    const html = renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/settings#tax-documents'] }, createElement(QueryClientProvider, { client }, createElement(Prefs!, null, createElement(Data!, { fallback: 'loading' }, createElement(Settings!))))));
    vi.unstubAllGlobals();
    expect(html).toContain('Every figure stored for 2025/26 (2)');
    for (const label of ['Gross interest', 'Medical cover']) expect(html).toContain(label);
    for (const label of ['Interest before', 'Paid in to date', 'Yearly pension forecast', 'August work']) expect(html).not.toContain(label);
  });
});
