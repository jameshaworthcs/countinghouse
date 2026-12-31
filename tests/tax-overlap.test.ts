// Overlapping statements may be separate money. Both views must keep the figures and say what to check.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import type { SelfAssessmentResponse, TaxDocumentsResponse } from '../src/shared/api';
import { ExtractionSchema, type Figure } from '../src/shared/schema';
import { commitDraft } from '../src/server/ingest/commit';
import { buildDraft } from '../src/server/ingest/draft';

const year = '2025/26';
const annual = { periodStart: '2025-04-06', periodEnd: '2026-04-05' };
const quarter = { periodStart: '2025-04-06', periodEnd: '2025-07-05' };
const kinds = [
  ['rental_income', 'property'],
  ['self_employment_income', 'self-employment'],
  ['benefit_in_kind', 'bik'],
  ['gift_aid_donation', 'gift-aid'],
] as const;
const fig = (kind: Figure['kind'], label: string, amount: number, dates: Partial<Figure>): Figure => ({
  id: figureId(kind, amount, dates.periodEnd ?? '', '', label, 'test'),
  kind,
  label,
  amount,
  payer: 'Example Group',
  currency: 'GBP',
  source: {},
  createdAt: '2026-06-01T09:00:00+01:00',
  ...dates,
});

let dir: string;
let app: App;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'tax-overlap-'));
  app = await createApp(
    loadConfig({
      FINANCE_DATA_DIR: path.join(dir, 'demo'),
      FINANCE_WORK_DIR: path.join(dir, 'work'),
      FINANCE_WATCH: '0',
    }),
    { version: 'test', env: {}, inbox: false },
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function views(figures: Figure[], label = year) {
  if (figures.length) await app.ctx.store.addFigures(figures, 'test: figures');
  const get = async <T>(route: string) => {
    const res = await app.app.request(`http://localhost/api/${route}?taxYear=${label}`, {
      headers: { host: 'localhost' },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };
  const sa = await get<SelfAssessmentResponse>('self-assessment');
  const docs = await get<TaxDocumentsResponse>('tax-documents');
  return { sa, docs, warnings: [(sa.taxReturn ?? sa).overlapWarning, docs.overlapWarning] };
}

/** Use the upload path so the figure gets its date from the document, just as a real one does. */
async function importFigures(
  fileName: string,
  documentDate: string | undefined,
  figures: Pick<Figure, 'kind' | 'label' | 'amount' | 'payer' | 'taxYear' | 'periodStart' | 'periodEnd'>[],
) {
  const store = app.ctx.store;
  const n = String(store.imports.length + 1);
  const stamp = '2026-05-10T09:00:00+01:00';
  const document = {
    id: `doc_${n.padStart(16, '0')}`,
    sha256: n.padStart(64, '0'),
    fileName,
    mediaType: 'application/pdf',
    size: 1,
  };
  const raw = ExtractionSchema.parse({
    documentType: figures[0]?.kind === 'benefit_in_kind' ? 'p11d' : 'tax_document',
    documentDate,
    figures,
  });
  const draft = buildDraft(raw, { store, document, uploadedOn: '2026-05-10' });
  const workFile = path.join(dir, `upload-${n}.pdf`);
  await writeFile(workFile, n);
  await commitDraft(store, {
    record: {
      id: `imp_20260510_090000_${n.padStart(4, '0')}`,
      status: 'review',
      createdAt: stamp,
      updatedAt: stamp,
      origin: 'upload',
      document,
      extraction: { warnings: [], raw },
    },
    draft,
    workFile,
  });
  return draft.figures;
}

it('ticks equal Gift Aid receipts on different days but leaves a second copy unticked', async () => {
  const gift = { kind: 'gift_aid_donation', payer: 'Example Trust', label: 'Monthly gift', amount: 25, taxYear: year } as const;
  const receipt = async (name: string, day: string) => (await importFigures(name, day, [gift]))[0]!.include;
  expect(await receipt('May.pdf', '2025-05-16')).toBe(true);
  expect(await receipt('June.pdf', '2025-06-16')).toBe(true);
  expect(await receipt('May copy.pdf', '2025-05-16')).toBe(false);
  expect(app.ctx.store.figures.map((f) => f.date).sort()).toEqual(['2025-05-16', '2025-06-16']);
  const { docs, warnings } = await views([]);
  expect(docs.other[0]?.total).toBe(50);
  expect(warnings).toEqual([undefined, undefined]);
});

it.each([
  ['a copy with no readable date', undefined],
  ['an annual statement of that one gift', '2026-04-20'],
])('leaves %s unticked after its receipt', async (_what, documentDate) => {
  const gift = { kind: 'gift_aid_donation', payer: 'Example Trust', label: 'Gift', amount: 25, taxYear: year } as const;
  await importFigures('Receipt.pdf', '2025-05-16', [gift]);
  expect(await importFigures('Second.pdf', documentDate, [gift])).toMatchObject([{ include: false }]);
});

it.each([
  ['a receipt with a date after one with none', undefined, '2025-05-16', {}, false],
  ['two receipts with no date', undefined, undefined, {}, false],
  ['another amount on the same day', '2025-05-16', '2025-05-16', { amount: 30 }, true],
  ['another charity on the same day', '2025-05-16', '2025-05-16', { payer: 'Sample Trust' }, true],
  ['receipts on two days that name no tax year', '2025-05-16', '2025-06-16', { taxYear: undefined }, true],
  ['one receipt twice that names no tax year', '2025-05-16', '2025-05-16', { taxYear: undefined }, false],
  // Only gifts are told apart by the day: a certificate issued again is the same interest.
  ['an interest certificate issued again', '2025-05-16', '2025-06-16', { kind: 'interest_paid' }, false],
] as const)('checks the day of %s', async (_what, before, after, change, include) => {
  const gift = { kind: 'gift_aid_donation', payer: 'Example Trust', label: 'Gift', amount: 25, taxYear: year } as const;
  // What differs is on the second alone, unless both must share it to be compared.
  const both = 'kind' in change || 'taxYear' in change;
  await importFigures('First.pdf', before, [both ? { ...gift, ...change } : gift]);
  expect(await importFigures('Second.pdf', after, [{ ...gift, ...change }])).toMatchObject([{ include }]);
  expect(app.ctx.store.figures).toHaveLength(include ? 2 : 1);
});

it('counts two equal gifts on one receipt, and neither again when it is uploaded twice', async () => {
  const gift = { kind: 'gift_aid_donation', payer: 'Example Trust', label: 'Gift', amount: 25, taxYear: year } as const;
  expect(await importFigures('Receipt.pdf', '2025-05-16', [gift, gift])).toMatchObject([{ include: true }, { include: true }]);
  expect(await importFigures('Receipt copy.pdf', '2025-05-16', [gift, gift])).toMatchObject([{ include: false }, { include: false }]);
  expect((await views([])).docs.other[0]?.total).toBe(50);
});

it('matches a repeated Gift Aid statement by period even if its issue date changes', async () => {
  const figures = [{ kind: 'gift_aid_donation', payer: 'Example Trust', label: 'Gifts', amount: 25, taxYear: year, ...annual }] as const;
  await importFigures('Gifts.pdf', '2026-04-20', [...figures]);
  expect(await importFigures('Gifts copy.pdf', '2026-05-01', [...figures])).toMatchObject([{ include: false }]);
});

it.each([
  ['2026-05-10', undefined, '5 Apr 2026'],
  ['2026-04-05', undefined, '5 Apr 2026'],
  [undefined, undefined, '5 Apr 2026'],
  ['2026-05-10', '2026-03-31', '31 Mar 2026'],
  ['2026-05-10', '2026-04-01', '1 Apr 2026'],
  ['2026-05-10', '2026-04-04', '4 Apr 2026'],
  ['2026-05-10', '2026-04-05', '5 Apr 2026'],
] as const)(
  'uses the named year for a statement issued on %s with period end %s',
  async (issued, periodEnd, end) => {
    for (const [kind, item] of kinds) {
      await importFigures(`${item}.pdf`, issued, [
        { kind, label: 'Year', amount: 12000, taxYear: year, periodEnd },
      ]);
    }
    await importFigures(
      'Quarter.pdf',
      '2025-07-08',
      kinds.map(([kind]) => ({ kind, label: 'First quarter', amount: 3000, ...quarter })),
    );
    const { sa, docs, warnings } = await views([]);
    for (const [kind, item] of kinds) {
      expect(sa.sections.flatMap((s) => s.items).find((i) => i.id === item)?.amount).toBe(15000);
      expect(docs.other.find((g) => g.kind === kind)?.total).toBe(15000);
    }
    for (const warning of warnings) {
      expect.soft(warning?.groups).toHaveLength(4);
      for (const group of warning?.groups ?? []) {
        expect(group.documents[0]).toContain(`6 Apr 2025 – ${end}`);
        expect(group.documents[1]).toContain('6 Apr – 5 Jul 2025');
      }
    }
  },
);

it.each([
  { taxYear: year, periodEnd: '2025-09-30' },
  { taxYear: year, periodEnd: '2026-03-30' },
  { taxYear: year, periodEnd: '2026-04-06' },
  { periodEnd: '2026-03-31' },
  { taxYear: year, periodStart: '2026-03-31', periodEnd: '2026-03-31' },
])('does not extend %j back to the first quarter', async (dates) => {
  const kind = 'self_employment_income';
  await importFigures('Income.pdf', '2026-05-10', [{ kind, label: 'Income', amount: 500, ...dates }]);
  await importFigures('Quarter.pdf', '2025-07-08', [
    { kind, label: 'First quarter', amount: 3000, ...quarter },
  ]);
  const { docs, warnings } = await views([]);
  expect(docs.other[0]?.total).toBe(3500);
  expect(warnings).toEqual([undefined, undefined]);
});

it('keeps dated Gift Aid receipts separate and stops a March statement on its printed last day', async () => {
  const kind = 'gift_aid_donation';
  for (const [date, amount] of [
    ['2025-11-15', 30],
    ['2026-03-31', 20],
    ['2026-04-01', 25],
  ] as const) {
    await importFigures(`${date}.pdf`, date, [{ kind, label: 'Gift', amount, taxYear: year }]);
  }
  expect((await views([])).warnings).toEqual([undefined, undefined]);
  await importFigures('Gifts.pdf', '2026-05-10', [
    { kind, label: 'Gifts', amount: 50, taxYear: year, periodEnd: '2026-03-31' },
  ]);
  const { warnings, docs } = await views([]);
  expect(docs.other[0]?.total).toBe(125);
  for (const w of warnings)
    expect(w?.groups[0]?.documents).toEqual([
      'Gifts.pdf · Gifts (6 Apr 2025 – 31 Mar 2026)',
      '2025-11-15.pdf · Gift (15 Nov 2025)',
      '2026-03-31.pdf · Gift (31 Mar 2026)',
    ]);
});

it('keeps two dated Gift Aid receipts separate and checks each against a year ending on 5 April', async () => {
  const kind = 'gift_aid_donation';
  await importFigures('Spring.pdf', '2025-05-10', [
    { kind, label: 'Spring gift', amount: 25, taxYear: year },
  ]);
  await importFigures('Autumn.pdf', '2025-10-12', [
    { kind, label: 'Autumn gift', amount: 40, taxYear: year },
  ]);
  expect((await views([])).warnings).toEqual([undefined, undefined]);
  await importFigures('Gifts.pdf', '2026-05-10', [
    { kind, label: 'Gifts', amount: 65, taxYear: year, periodEnd: annual.periodEnd },
  ]);
  const { warnings, docs } = await views([]);
  expect(docs.other[0]?.total).toBe(130);
  for (const w of warnings)
    expect(w?.groups[0]?.documents).toEqual([
      'Gifts.pdf · Gifts (6 Apr 2025 – 5 Apr 2026)',
      'Spring.pdf · Spring gift (10 May 2025)',
      'Autumn.pdf · Autumn gift (12 Oct 2025)',
    ]);
});

it('uses an explicit day even on 5 April and an explicit quarter even with a later issue date', async () => {
  const kind = 'gift_aid_donation';
  await importFigures('First.pdf', '2026-05-10', [
    { kind, label: 'First quarter', amount: 50, taxYear: year, ...quarter },
  ]);
  await importFigures('Last.pdf', '2026-05-10', [
    {
      kind,
      label: 'Last day',
      amount: 25,
      taxYear: year,
      periodStart: annual.periodEnd,
      periodEnd: annual.periodEnd,
    },
  ]);
  const { warnings, docs } = await views([]);
  expect(docs.other[0]?.total).toBe(75);
  expect(warnings).toEqual([undefined, undefined]);
});

it.each([
  [annual, '5 Apr 2026'],
  [{ taxYear: year, periodEnd: '2026-03-31' }, '31 Mar 2026'],
] as const)(
  'does not compare lines on one P11D for %j, but still checks a second document',
  async (dates, end) => {
    const kind = 'benefit_in_kind';
    await importFigures('Benefits.pdf', '2026-05-10', [
      { kind, label: 'Car', amount: 4000, ...dates },
      { kind, label: 'Medical cover', amount: 600, ...dates },
    ]);
    const { warnings, docs } = await views([]);
    expect(docs.other[0]?.total).toBe(4600);
    expect.soft(warnings).toEqual([undefined, undefined]);
    await importFigures('Benefits.pdf', '2026-05-11', [{ kind, label: 'Total', amount: 4600, ...dates }]);
    for (const w of (await views([])).warnings)
      expect(w?.groups[0]?.documents.sort()).toEqual([
        `Benefits.pdf · Car (6 Apr 2025 – ${end})`,
        `Benefits.pdf · Medical cover (6 Apr 2025 – ${end})`,
        `Benefits.pdf · Total (6 Apr 2025 – ${end})`,
      ]);
  },
);

it('names the lines when a single document gives a year and a quarter', async () => {
  const kind = 'rental_income';
  await importFigures('Rent.pdf', '2026-05-10', [
    { kind, label: 'Annual rent', amount: 12000, ...annual },
    { kind, label: 'Quarterly rent', amount: 3000, ...quarter },
  ]);
  const { warnings, docs } = await views([]);
  expect(docs.other[0]?.total).toBe(15000);
  for (const w of warnings)
    expect(w?.groups[0]?.documents).toEqual([
      'Rent.pdf · Annual rent (6 Apr 2025 – 5 Apr 2026)',
      'Rent.pdf · Quarterly rent (6 Apr – 5 Jul 2025)',
    ]);
});

it('leaves zero figures in the list without warning about them', async () => {
  const kind = 'self_employment_income';
  const { warnings, docs } = await views([
    fig(kind, 'Annual', 0, annual),
    fig(kind, 'Quarter', 3000, quarter),
  ]);
  expect(docs.other[0]?.figures).toHaveLength(2);
  expect(docs.other[0]?.total).toBe(3000);
  expect(warnings).toEqual([undefined, undefined]);
});

it.each(kinds)(
  'keeps the year and quarter of %s and flags both on the return and in Tax documents',
  async (kind, item) => {
    const { sa, docs, warnings } = await views([
      fig('gross_pay', 'Pay', 30000, { taxYear: year }),
      fig(kind, 'Annual statement', 12000, annual),
      fig(kind, 'First quarter', 3000, quarter),
    ]);
    expect(sa.sections.flatMap((s) => s.items).find((i) => i.id === item)?.amount).toBe(15000);
    expect(docs.other[0]?.total).toBe(15000);
    const r = sa.taxReturn!;
    if (kind === 'benefit_in_kind' || kind === 'gift_aid_donation') {
      const key = kind === 'benefit_in_kind' ? /^SA102:.*:15$/ : /^TR4:5$/;
      expect(r.pages.flatMap((p) => p.boxes).find((b) => key.test(b.key))?.value).toBe(15000);
    } else {
      expect(r.questions.find((q) => q.key === `q:${item}`)?.inferred?.why).toContain('£15,000');
    }
    for (const warning of warnings) {
      expect.soft(warning?.message).toMatch(/check.*separate.*twice/i);
      expect.soft(warning?.groups).toEqual([
        {
          label: docs.other[0]!.label,
          documents: ['Annual statement (6 Apr 2025 – 5 Apr 2026)', 'First quarter (6 Apr – 5 Jul 2025)'],
        },
      ]);
    }
  },
);

it.each(kinds)(
  'does not warn for consecutive quarters or two individual payments of %s on the same day',
  async (kind) => {
    const { warnings } = await views([
      fig(kind, 'First quarter', 3000, quarter),
      fig(kind, 'Second quarter', 3000, {
        taxYear: year,
        periodStart: '2025-07-06',
        periodEnd: '2025-10-05',
      }),
      fig(kind, 'One payment', 50, { date: '2025-12-01' }),
      fig(kind, 'Another payment', 60, { periodStart: '2025-12-01', periodEnd: '2025-12-01' }),
    ]);
    expect(warnings).toEqual([undefined, undefined]);
  },
);

it('names the source file and keeps a short benefit linked to a job in Tax documents', async () => {
  const importId = 'imp_20260501_090000_000a';
  const stamp = '2026-05-01T09:00:00+01:00';
  await app.ctx.store.saveImport(
    {
      id: importId,
      status: 'committed',
      createdAt: stamp,
      updatedAt: stamp,
      origin: 'upload',
      document: {
        id: 'doc_000000000000000a',
        sha256: 'a'.repeat(64),
        fileName: 'Cover.pdf',
        mediaType: 'application/pdf',
        size: 1,
      },
      extraction: { warnings: [] },
    },
    'test: statement',
  );
  const { docs, warnings } = await views([
    fig('benefit_in_kind', 'Annual cover', 900, {
      taxYear: year,
      employmentId: 'example-job',
      source: { importId },
    }),
    fig('benefit_in_kind', 'Quarterly cover', 225, { ...quarter, employmentId: 'example-job' }),
  ]);
  expect(docs.other[0]?.total).toBe(1125);
  for (const w of warnings)
    expect(w?.groups[0]?.documents).toEqual([
      'Cover.pdf · Annual cover (6 Apr 2025 – 5 Apr 2026)',
      'Quarterly cover (6 Apr – 5 Jul 2025)',
    ]);
});

it('ignores a recognised copy, another kind, another tax year and a figure with no exchange rate', async () => {
  const { warnings, docs } = await views([
    fig('rental_income', 'Rent', 12000, { taxYear: year }),
    fig('rental_income', 'Rent', 12000, annual),
    fig('gift_aid_donation', 'Gift', 50, quarter),
    fig('rental_income', 'Earlier', 250, { taxYear: '2024/25' }),
    fig('rental_income', 'No rate', 60, { ...quarter, currency: 'NZD' }),
  ]);
  expect(docs.other.find((g) => g.kind === 'rental_income')?.total).toBe(12000);
  expect(warnings).toEqual([undefined, undefined]);
});

it('groups crossing periods and shared end days once, even before the box-by-box return', async () => {
  const { warnings } = await views(
    [
      fig('rental_income', 'Late', 400, { periodStart: '2025-02-01', periodEnd: '2025-03-01' }),
      fig('rental_income', 'Early', 250, { periodStart: '2024-11-01', periodEnd: '2025-01-01' }),
      fig('rental_income', 'Middle', 300, { periodStart: '2024-12-01', periodEnd: '2025-02-01' }),
    ],
    '2024/25',
  );
  for (const w of warnings)
    expect(w?.groups.map((g) => g.documents)).toEqual([
      ['Early (1 Nov 2024 – 1 Jan 2025)', 'Middle (1 Dec 2024 – 1 Feb 2025)', 'Late (1 Feb – 1 Mar 2025)'],
    ]);
});

it('shows the warning on both pages for a year without dates and a dated payment', async () => {
  await importFigures('Statement.pdf', '2026-05-10', [
    { kind: 'gift_aid_donation', label: 'Gifts <annual>', amount: 500, taxYear: year },
  ]);
  const { sa, docs } = await views([
    ...kinds
      .filter(([kind]) => kind !== 'gift_aid_donation')
      .flatMap(([kind, item]) => [
        fig(kind, `Annual ${item}`, 12000, annual),
        fig(kind, `Quarterly ${item}`, 3000, quarter),
      ]),
    fig('gift_aid_donation', 'Spring gift', 100, { date: '2025-04-06' }),
  ]);
  expect(sa.taxReturn?.overlapWarning?.groups).toHaveLength(4);
  expect(sa.taxReturn?.overlapWarning).toEqual(docs.overlapWarning);
  vi.stubGlobal('window', {
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
    location: { origin: 'http://localhost' },
  });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  const web = (file: string) =>
    import(/* @vite-ignore */ `../src/web/${file}`) as Promise<
      Record<string, ComponentType<Record<string, unknown>>>
    >;
  const Data = (await web('lib/data.tsx')).DataProvider!;
  const Prefs = (await web('lib/prefs.tsx')).PrefsProvider!;
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [] });
  client.setQueryData(['tax-years'], [year]);
  client.setQueryData(['self-assessment', year], sa);
  client.setQueryData(['tax-documents', ''], docs);
  client.setQueryData(['figures'], app.ctx.store.figures);
  for (const [page, url, route] of [
    ['TaxYear', `/tax/self-assessment?year=${year}`, '/tax/:tab'],
    ['Settings', '/settings#tax-documents', '/settings'],
  ] as const) {
    const Page = (await web(`pages/${page}.tsx`)).default!;
    const body = h(Routes, null, h(Route, { path: route, element: h(Page) }));
    const html = renderToStaticMarkup(
      h(
        MemoryRouter,
        { initialEntries: [url] },
        h(QueryClientProvider, { client }, h(Prefs, null, h(Data, { fallback: 'loading' }, body))),
      ),
    );
    expect(html).toContain('Statement.pdf · Gifts &lt;annual&gt;');
    const text = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>');
    expect.soft(text.includes('Check overlapping figures'), page).toBe(true);
    for (const group of docs.overlapWarning!.groups) {
      expect(text.includes(group.label), page).toBe(true);
      for (const doc of group.documents) expect(text.includes(doc), `${page} shows ${doc}`).toBe(true);
    }
    expect(text.includes('Spring gift (6 Apr 2025)'), page).toBe(true);
    expect.soft(text.includes('counted twice'), page).toBe(true);
  }
});
