// What the web kit puts on the page (server-rendered, no browser): a row in its own currency, amounts
// that never break apart or leak, status in words, and labels on what you tick. All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapResponse, Signal } from '../src/shared/api';
import type { Transaction } from '../src/shared/schema';

// Tests are type-checked without JSX, so the components come in by a path the checker does not follow.
type Component = ComponentType<Record<string, unknown>>;
const web = (path: string) => {
  const file = `../src/web/${path}`;
  return import(/* @vite-ignore */ file) as Promise<Record<string, Component>>;
};
const [{ BudgetMeter, Meter }, { SignalList }, { PrivateText }, { CorrectionTrail, OriginalRow, TransactionList }, { AmountInput, Checkbox, EmptyState, Money }, { DataProvider }, { PrintedList }, { JobLine }, { EmploymentPages }, { TextCheck }, { descriptionSelects }, { ReducesField }, { PrefsProvider }, { ReceiptsSection, SplitSection }, { EarmarkSetupForm }, { ChangeBody }] = await Promise.all([
  web('components/charts/bars'),
  web('components/Intel'),
  web('components/Private'),
  web('components/TransactionList'),
  web('components/ui'),
  web('lib/data'),
  web('components/PrintedValues'),
  web('components/JobIds'),
  web('pages/TaxYear'),
  web('pages/Review'),
  web('components/CsvMapping'),
  web('components/CompanyLedger'),
  web('lib/prefs'),
  web('components/SplitReceipts'),
  web('components/EarmarkSetup'),
  web('components/Proposals'),
]);

const h = (component: Component | undefined, props: Record<string, unknown>, children?: ReactNode) => createElement(component!, props, ...(children === undefined ? [] : [children]));
const text = (html: string) => html.replace(/<[^>]+>/g, '');
/** What privacy mode leaves readable: everything outside `.sensitive`. */
const readable = (html: string) => text(html.replace(/<span class="[^"]*\bsensitive\b[^"]*">[^<]*<\/span>/g, '▒'));

function app(children: ReactNode, answers: [key: string[], answer: unknown][] = []): string {
  const client = new QueryClient();
  for (const [key, answer] of answers) client.setQueryData(key, answer);
  const accounts = [
    { id: 'euro', name: 'Example euro account', type: 'current', currency: 'EUR', status: 'open' },
    { id: 'main', name: 'Example current account', type: 'current', currency: 'GBP', status: 'open' },
  ];
  client.setQueryData(['bootstrap'], { accounts, categories: [], institutions: [], earmarks: [], settings: { extraction: { readReceipts: false } } } satisfies Partial<Record<keyof BootstrapResponse, unknown>>);
  client.setQueryData(['company-accounts'], []);
  client.setQueryData(['companies'], []);
  return renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, h(DataProvider, { fallback: 'loading' }, children))));
}

describe('the list of transactions', () => {
  it('shows each row in its own account’s currency, never £ for a euro one', () => {
    const tx = (id: string, accountId: string, currency: string) => ({ id, accountId, currency, date: '2026-10-05', amount: -25.5, description: 'EXAMPLE SHOP', source: {} }) satisfies Partial<Transaction>;
    const html = app(h(TransactionList, { items: [tx('t1', 'euro', 'EUR'), tx('t2', 'main', 'GBP')] }));
    expect(text(html)).toContain('-€25.50');
    expect(text(html).match(/-£25\.50/g)).toHaveLength(1);
    expect(readable(html)).not.toMatch(/25\.50/);
  });
});

describe('a transaction’s split, receipts and corrections', () => {
  const tx = (currency: string, over: Partial<Transaction> = {}) => ({ id: 'tx_00000000000000aa', accountId: currency === 'EUR' ? 'euro' : 'main', currency, date: '2026-10-05', amount: -25.5, description: 'EXAMPLE SHOP', source: {}, ...over }) satisfies Partial<Transaction>;
  const splits = [{ category: 'groceries', amount: -20 }, { category: 'household', amount: -5.5 }];
  const line = (amount: string) => ({ category: 'groceries', amount, note: '' });
  const split = (t: unknown, proposal: unknown) => app(h(SplitSection, { tx: t, proposal, onProposalUsed: () => undefined, onSaved: () => undefined }));

  it.each([
    ['EUR', '€'],
    ['USD', 'US$'],
    ['GBP', '£'],
  ])('are in its own currency (%s)', (currency, sign) => {
    const others = ['€', 'US$', '£'].filter((s) => s !== sign);
    const pages = [
      [split(tx(currency, { splits }), null), `-${sign}20.00`, `-${sign}5.50`],
      [split(tx(currency), [line('20.00'), line('')]), `${sign}5.50 left to split`],
      [split(tx(currency), [line('20.00'), line('6.00')]), `${sign}0.50 more than the payment`],
      [app(h(CorrectionTrail, { tx: tx(currency, { corrections: [{ field: 'amount', from: -26, to: -25.5, at: '2026-10-06T09:00:00.000Z' }] }) })), `was -${sign}26.00, now -${sign}25.50`],
      [
        app(h(ReceiptsSection, { tx: tx(currency), onPropose: () => undefined }), [
          [['receipts', 'tx_00000000000000aa'], [{ id: 'rct_00000000000000aa', status: 'read', document: { id: 'd1', fileName: 'receipt.png' }, reading: { model: 'example', merchant: 'Example shop', date: null, total: -25.5, lines: [{ description: 'APPLES', amount: -20, category: null }], notes: [] } }]],
        ]),
        `total -${sign}25.50`,
        `-${sign}20.00`,
      ],
    ] as const;
    for (const [html, ...amounts] of pages) {
      for (const amount of amounts) expect(text(html)).toContain(amount);
      for (const other of others) expect(html).not.toContain(other);
    }
    expect(pages[1][0]).toContain(`placeholder="${sign}"`);
  });

  it('offer a receipt as a split only when its lines could be saved as one', () => {
    const page = (lines: { amount: number; category: string | null }[], over: Partial<Transaction> = {}) =>
      app(h(ReceiptsSection, { tx: tx('GBP', over), onPropose: () => undefined }), [
        [['receipts', 'tx_00000000000000aa'], [{ id: 'rct_00000000000000aa', status: 'read', document: { id: 'd1', fileName: 'receipt.png' }, reading: { model: 'example', merchant: 'Example shop', date: null, total: -25.5, lines: lines.map((l) => ({ description: 'EXAMPLE', ...l })), notes: [] } }]],
      ]);
    const groceries = { amount: -30.5, category: 'groceries' };
    expect(page([{ amount: -20, category: 'groceries' }, { amount: -5.5, category: 'household' }])).toContain('Use as a split');
    expect(page([groceries, { amount: 5, category: null }])).not.toContain('Use as a split');
    expect(page([groceries, { amount: 30.5, category: null }], { amount: 0 })).not.toContain('Use as a split');
  });

  it('name each field of a split by its line, for a screen reader', () => {
    const html = split(tx('GBP'), [line('20.00'), line('5.50')]);
    expect([...html.matchAll(/<(select|input|button)\b[^>]*aria-label="([^"]*)"/g)].map((m) => [m[1], m[2]])).toEqual(
      [1, 2].flatMap((n) => [['select', `Category of line ${n}`], ['input', `Amount of line ${n}`], ['button', `Remove line ${n}`]]),
    );
    expect(html.match(/<select\b/g)).toHaveLength(2);
  });
});

describe('the rules for money set aside', () => {
  it('name the share or the amount a rule counts, beside its menu', () => {
    const rule = { name: 'Example rule', effect: 'add' };
    const current = { everyday: ['main'], setAside: [], pots: [{ id: 'example', name: 'Example pot', start: '2026-01-01', opening: 0, rules: [{ ...rule, id: 'share', portion: { percent: 30 } }, { ...rule, id: 'part', portion: { upTo: 100 } }] }] };
    const html = app(h(EarmarkSetupForm, { current, onDone: () => undefined }));
    const field = (value: string) => html.match(new RegExp(`<input[^>]*value="${value}"[^>]*>`))?.[0];
    expect(field('30')).toContain('aria-label="Share that counts (%)"');
    expect(field('100')).toContain('aria-label="Most that counts (£)"');
  });
});

describe('amounts', () => {
  it('keep their minus sign on the same line, and are hidden in privacy mode', () => {
    const html = renderToStaticMarkup(h(Money, { value: -1200 }));
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('sensitive');
  });

  it('are hidden in the field they are typed in, with or without a ± button', () => {
    for (const signed of [false, true]) expect(renderToStaticMarkup(h(AmountInput, { value: '1200', onText: () => undefined, signed }))).toMatch(/<input[^>]*class="[^"]*\bsensitive\b/);
  });

  it('have no plain field of their own: every field that starts with a £ is an AmountInput', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const root = new URL('../src/web/', import.meta.url);
    const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.tsx'));
    expect(files.length).toBeGreaterThan(50);
    const plain: string[] = [];
    for (const f of files) for (const [field] of (await readFile(new URL(f, root), 'utf8')).matchAll(/<(?:Input|input)\b[^\n]*placeholder="£"[^\n]*/g)) if (!field.includes('sensitive')) plain.push(`${f}: ${field}`);
    expect(plain).toEqual([]);
  });

  it('are hidden inside a sentence, whose words stay; a rule’s own limit stays too where it is about one', () => {
    const say = 'You paid in £8,250.40 of the £20,000 allowance';
    expect(readable(renderToStaticMarkup(h(PrivateText, { children: say })))).toBe('You paid in ▒ of the ▒ allowance');
    const html = renderToStaticMarkup(h(PrivateText, { rules: true, children: say }));
    expect(readable(html)).toBe('You paid in ▒ of the £20,000 allowance');
    expect(html).toMatch(/data-public="true"[^>]*>£20,000</);
  });
});

describe('what a document prints, in privacy mode', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('hides every cell of the original row, and keeps their names', () => {
    const html = renderToStaticMarkup(h(OriginalRow, { raw: { Date: '05/10/2026', 'Money out': '1234.56', Balance: '£9,876.54', Notes: 'card 12345678' } }));
    expect(readable(html)).toMatch(/Date.*Money out.*Balance.*Notes/);
    expect(readable(html)).not.toMatch(/1234|9,876|05\/10/);
  });

  it('hides the amounts in a printed label, and never breaks a value in the middle', () => {
    const html = renderToStaticMarkup(
      h(PrintedList, {
        printed: [
          { section: 'Tax on £45,000.00', label: 'Higher rate £9,730.00 at 40%', value: '£3892.00' },
          { label: 'Address', value: '1 Example Street, Example Town, Exampleshire' },
        ],
      }),
    );
    const words = html.replace(/<(span|dd) class="[^"]*\bsensitive\b[^"]*">[^<]*<\/\1>/g, '▒').replace(/<[^>]+>/g, '');
    expect(words).toContain('Higher rate ▒ at 40%');
    expect(words).toContain('Tax on ▒');
    expect(words).not.toMatch(/9,730|3892|45,000|Example Street/);
    expect(html).toMatch(/<dd class="[^"]*whitespace-nowrap[^"]*">£3892\.00</);
    // A long one still wraps, or it would run off a phone.
    expect(html).toMatch(/<dd class="(?![^"]*whitespace-nowrap)[^"]*">1 Example Street/);
  });

  it('leaves an asset’s cost out of a list to choose from, where it could not be blurred', () => {
    const list = (privacy: 'on' | 'off') => {
      vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'finance.privacy' ? privacy : null) });
      vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
      return text(renderToStaticMarkup(h(PrefsProvider, {}, h(ReducesField, { value: '', onChange: () => undefined, assets: [{ id: 'a', memo: 'Example laptop', acquired: '2026-02-03', cost: 123_456 }] }))));
    };
    expect(list('off')).toContain('Example laptop · 3 Feb 2026 · £1234.56');
    expect(list('on')).toContain('Example laptop · 3 Feb 2026');
    expect(list('on')).not.toContain('1234');
  });

  it('hides a job’s PAYE reference and payroll number wherever the job is described', () => {
    const line = renderToStaticMarkup(h(JobLine, { job: { employer: 'Example Ltd', payeReference: '123/AB456', payrollNumbers: ['0042', '0077'], dates: ['started 1 Sep 2025', undefined], names: ['Example Ltd', 'Example Group'] } }));
    expect(readable(line)).toBe('PAYE ▒ · payroll no. ▒ · started 1 Sep 2025 · also called Example Group');
    const employment = { key: 'a', employer: 'Example Ltd', payeReference: '123/AB456', startedOn: '2025-09-01', endedOn: null, final: true, pay: 12_000, tax: 1200, studentLoan: null, basis: 'its P60' };
    const page = renderToStaticMarkup(h(EmploymentPages, { sa: { employments: [employment, { ...employment, key: 'b', payeReference: null }] } }));
    expect(readable(page)).toContain('PAYE reference ▒ · started 1 Sep 2025');
    expect(readable(page)).toContain('PAYE reference not known');
    expect(readable(page)).not.toContain('123/AB456');
  });
});

describe('reading a document', () => {
  it('says how many figures were found of those looked for, and marks a shortfall', () => {
    const say = (checked: number, found: number) => renderToStaticMarkup(h(TextCheck, { checked, found }));
    expect(text(say(14, 12))).toContain('12 of 14 figures');
    expect(say(14, 12)).toContain('text-warn-ink');
    expect(text(say(14, 14))).toContain('all 14 figures');
    expect(say(14, 14)).not.toContain('text-warn-ink');
    expect(say(0, 0)).toBe('');
  });

  it('knows each description column by its place, so choosing another keeps the keyboard there', () => {
    const selects = descriptionSelects as unknown as (parts: string[], options: () => null, onChange: () => void) => { key: string | null }[];
    const keys = (parts: string[]) => selects(parts, () => null, () => undefined).map((s) => s.key);
    expect(keys(['Who', 'What'])).toEqual(keys(['Who', 'Where']));
    // One more, or one fewer, leaves the ones before it as they were.
    expect(keys(['Who', 'What']).slice(0, 2)).toEqual(keys(['Who']));
    expect(new Set(keys(['Who', 'What'])).size).toBe(3);
  });
});

describe('tables', () => {
  it('are named by what is in them, not “Table”, nor what is said when there is nothing', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const root = new URL('../src/web/', import.meta.url);
    const wrong: string[] = [];
    let seen = 0;
    for (const f of (await readdir(root, { recursive: true })).filter((x) => x.endsWith('.tsx'))) {
      const source = await readFile(new URL(f, root), 'utf8');
      for (const [, label] of source.matchAll(/<TableScroll label="([^"]+)"/g)) {
        seen++;
        if (/^(Table|Figures|Totals)$|^(No|Nothing|It could not)\b/.test(label!) || source.includes(`<EmptyState title="${label}"`)) wrong.push(`${f}: ${label}`);
      }
    }
    expect(seen).toBeGreaterThan(30);
    expect(wrong).toEqual([]);
  });
});

describe('status, never by colour alone', () => {
  /** With the preferences a page has: privacy mode on or off. */
  const drawn = (children: ReactNode, privacy: 'on' | 'off' = 'off') => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'finance.privacy' ? privacy : null) });
    try {
      return renderToStaticMarkup(h(PrefsProvider, {}, children));
    } finally {
      vi.unstubAllGlobals();
    }
  };
  /** What a screen reader is told of the one meter drawn. */
  const spoken = (html: string): Record<string, string> => Object.fromEntries([...(/<div[^>]*role="meter"[^>]*>/.exec(html)?.[0] ?? '').matchAll(/aria-(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!] as const));

  it('gives a meter’s value within its range, and the real figures in words', () => {
    const meter = (used: number, extra = {}) => spoken(drawn(h(Meter, { label: 'Dividends', used, limit: 500, ...extra })));
    expect(meter(100)).toEqual({ label: 'Dividends', valuemin: '0', valuemax: '500', valuenow: '100', valuetext: '£100 of £500' });
    expect(meter(1632.72)).toEqual({ label: 'Dividends', valuemin: '0', valuemax: '500', valuenow: '500', valuetext: '£1,633 of £500, over the limit by £1,133' });
    expect(meter(-20)).toMatchObject({ valuenow: '0' });
    expect(meter(100, { atLeast: true })).toMatchObject({ valuetext: 'at least £100 of £500' });
    const budget = (spent: number, privacy?: 'on') => spoken(drawn(h(BudgetMeter, { label: 'Groceries', spent, budget: 300, expected: null, status: spent > 300 ? 'over' : 'ok' }), privacy));
    expect(budget(120)).toEqual({ label: 'Groceries', valuemin: '0', valuemax: '300', valuenow: '120', valuetext: '£120 of £300' });
    expect(budget(345)).toMatchObject({ valuemax: '300', valuenow: '300', valuetext: '£345 of £300, over by £45' });
  });

  it('tells a screen reader none of a meter’s figures in privacy mode', () => {
    const hidden = { valuemin: '0', valuemax: '100', valuenow: '0', valuetext: 'Amounts hidden' };
    for (const used of [100, 1632.72]) {
      expect(spoken(drawn(h(Meter, { label: 'Dividends', used, limit: 500 }), 'on'))).toEqual({ label: 'Dividends', ...hidden });
      expect(spoken(drawn(h(BudgetMeter, { label: 'Groceries', spent: used, budget: 300, expected: null, status: 'ok' }), 'on'))).toEqual({ label: 'Groceries', ...hidden });
    }
  });

  it('names each kind of signal, and hides the amounts in it', () => {
    const signals = (['warning', 'good', 'neutral'] as const).map((tone) => ({ id: tone, tone, title: `Spending up £${120}`, detail: 'Was £80 before.', rule: 'A category up by £50 or more' }) satisfies Signal);
    const html = renderToStaticMarkup(h(SignalList, { signals }));
    for (const name of ['Worth a look', 'Good news', 'For information']) expect(html).toContain(`aria-label="${name}"`);
    expect(readable(html)).not.toMatch(/£120|£80/);
    expect(html).toMatch(/data-public="true">A category up by £50/);
  });

  it('says when an allowance is nearly used, all used or gone over', () => {
    const meter = (used: number) => drawn(h(Meter, { label: 'Dividends', used, limit: 500 }));
    expect(text(meter(470))).toContain('Nearly used');
    expect(text(meter(500))).toContain('All used');
    expect(text(meter(640))).toContain('Over the limit');
    expect(text(meter(100))).not.toMatch(/used|Over/);
  });

  it('hides the share of a public limit with the amount it would give away', () => {
    expect(readable(drawn(h(Meter, { label: 'ISA allowance', used: 7300, limit: 20_000 })))).not.toMatch(/37%|7,300|12,700/);
  });
});

describe('the small kit', () => {
  it('gives a box with no words beside it a name, and keeps its size beside long ones', () => {
    const html = renderToStaticMarkup(h(Checkbox, { checked: true, onChange: () => undefined, ariaLabel: 'Record Example Shop' }));
    expect(html).toContain('aria-label="Record Example Shop"');
    expect(html).toContain('shrink-0');
  });

  it('has an empty state for inside a card, without the room of an empty page', () => {
    expect(renderToStaticMarkup(h(EmptyState, { title: 'Nothing yet' }))).toContain('py-12');
    expect(renderToStaticMarkup(h(EmptyState, { title: 'Nothing yet', compact: true }))).not.toContain('py-12');
  });
});

describe('a decided proposal that takes terms away', () => {
  const change = { key: 'rm', kind: 'remove_terms', account: 'main', asOf: '2026-09-01', importId: 'imp_20260902_090000_0a01', why: 'They are another account’s.' };
  const page = (proposal: Record<string, unknown>) => text(app(h(ChangeBody, { change, view: { proposal: { changes: [change], ...proposal }, changes: [{ change }], rows: {}, balances: {}, accounts: {} } })));

  it('says they are gone only when it was applied, not when it was left out', () => {
    expect(page({ status: 'applied', applied: ['rm'] })).toContain('They are no longer in your data.');
    const left = page({ status: 'applied', applied: ['other'] });
    expect(left).toContain('This change was not applied');
    expect(left).not.toMatch(/no longer in your data|taken away/);
  });

  it('dismissed or closed, it says they were gone then, or that its record does not have them', () => {
    expect(page({ status: 'dismissed', removedTerms: {} })).toContain('They were no longer in your data.');
    expect(page({ status: 'superseded' })).toContain('They were no longer in your data.');
    const older = page({ status: 'dismissed' });
    expect(older).toContain('Which terms they were was not kept.');
    expect(older).not.toContain('no longer in your data');
  });

  it('shows every record it takes away after a balance moved there, waiting, applied and dismissed', () => {
    const move = { key: 'move', kind: 'move_balance', balance: 'bal_00000000000000a1', to: 'main', why: 'The statement names this card.' };
    const view = { changes: [{ change: move }, { change }], rows: {}, balances: {}, accounts: {}, removedTerms: { rm: { rates: [{ applies: 'purchases', rate: 24.9 }], limit: 10000, also: [{ rates: [], limit: 9000 }] } } };
    for (const decided of [{ status: 'pending' }, { status: 'applied', applied: ['move', 'rm'] }, { status: 'dismissed' }]) {
      const shown = text(app(h(ChangeBody, { change, view: { ...view, proposal: { changes: [move, change], ...decided } } })));
      expect(shown).toContain('taken away:');
      expect(shown).toContain('24.9');
      expect(shown).toContain('10,000');
      expect(shown).toContain('9,000');
      expect(shown).not.toContain('no longer in your data');
    }
  });
});
