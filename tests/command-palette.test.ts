// The command palette (src/web/lib/palette.ts, components/CommandPalette.tsx): what it lists and finds,
// the keys that work it, and that no amount or account number is ever in it. All data is invented.

import fc from 'fast-check';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { formatMoney } from '../src/shared/money';
import { MENU, menuFor, PARTS } from '../src/web/lib/nav';
import { moveTo, paletteItems, paletteSections, type PaletteData } from '../src/web/lib/palette';
import { figureParts, safeName } from '../src/web/lib/privacy';
import { isPaletteShortcut } from '../src/web/lib/shortcut';

// Tests are type-checked without JSX, so the component comes in by a path the checker does not follow.
const file = '../src/web/components/CommandPalette.tsx';
const { PaletteBox } = (await import(/* @vite-ignore */ file)) as { PaletteBox: ComponentType<Record<string, unknown>> };

const DATA: PaletteData = {
  earmarks: true,
  companies: [
    { id: 'example-studio', name: 'Example Studio Ltd' },
    { id: 'sample-works', name: 'Sample Works Ltd' },
  ],
  accounts: [
    { id: 'main', name: 'Example Bank current', type: 'current', status: 'open' },
    { id: 'isa', name: 'Example Invest ISA', type: 'stocks_isa', status: 'open' },
    { id: 'old', name: 'Old saver', type: 'savings', status: 'closed' },
  ],
  imports: [
    { id: 'imp_1', name: 'statement-october.pdf', status: 'review' },
    { id: 'imp_2', name: 'export.csv', status: 'needs_mapping' },
  ],
  proposals: [{ id: 'prop_1', title: 'Link two transfers' }],
  privacy: false,
  dark: false,
};

const list = (data: Partial<PaletteData>, query = '') => paletteSections(paletteItems({ ...DATA, ...data }), query);
const rows = (data: Partial<PaletteData>, query = '') => list(data, query).flatMap((s) => s.items);
const labels = (query: string, data: Partial<PaletteData> = {}) => rows(data, query).map((i) => i.label);
const goes = (query: string, data: Partial<PaletteData> = {}) => {
  const run = rows(data, query)[0]!.run;
  return run.kind === 'go' ? run.to : run.kind;
};
const html = (data: Partial<PaletteData>, query = '') => renderToStaticMarkup(createElement(PaletteBox, { items: paletteItems({ ...DATA, ...data }), query, onQuery: () => undefined, onRun: () => undefined, onClose: () => undefined }));
/** What is said and shown, less what is typed in the field, which is yours to type. */
const shown = (markup: string) => markup.replace(/<input[^>]*>/, '');

describe('what the palette lists', () => {
  it('has every place in the menu, so a page added there is here too', () => {
    const to = rows({}).flatMap((i) => (i.run.kind === 'go' ? [i.run.to] : []));
    for (const p of MENU) if (p.to !== '/company') expect(to).toContain(p.to);
    for (const p of PARTS) expect(to).toContain(p.to);
    expect(new Set(to).size).toBe(to.length);
  });

  it('goes to accounts, companies, imports and proposals by their own pages', () => {
    expect(goes('example invest')).toBe('/accounts/isa');
    expect(goes('sample works')).toBe('/company/sample-works');
    expect(goes('sample works dividends')).toBe('/company/sample-works/dividends');
    expect(goes('sample works ask')).toBe('/company/sample-works/ask');
    expect(goes('statement-october')).toBe('/import/imp_1');
    expect(goes('link two')).toBe('/proposals/prop_1');
    expect(goes('budgets')).toBe('/spending#budgets');
    expect(goes('commitments')).toBe('/spending#regular-payments');
    expect(goes('capital gains')).toBe('/tax/capital-gains');
    expect(goes('sa108')).toBe('/tax/capital-gains');
    expect(goes('market data')).toBe('/settings#feeds');
    expect(goes('self assessment')).toBe('/tax/self-assessment');
  });

  it('leaves out what is not kept here', () => {
    const to = rows({ earmarks: false, companies: [] }).map((i) => (i.run.kind === 'go' ? i.run.to : ''));
    expect(to.some((t) => t === '/earmarks' || t.startsWith('/company'))).toBe(false);
  });

  it('says what privacy mode and the theme would change to', () => {
    expect(labels('privacy')[0]).toBe('Turn privacy mode on');
    expect(labels('privacy', { privacy: true })[0]).toBe('Turn privacy mode off');
    expect(labels('theme')[0]).toBe('Switch to the dark theme');
    expect(labels('theme', { dark: true })[0]).toBe('Switch to the light theme');
  });

  it('lists a few of many waiting, and finds the rest by name', () => {
    const imports = Array.from({ length: 30 }, (_, i) => ({ id: `imp_${i}`, name: `page-${i}.pdf`, status: 'review' as const }));
    expect(rows({ imports }).filter((i) => i.id.startsWith('import:'))).toHaveLength(6);
    expect(goes('page-29', { imports })).toBe('/import/imp_29');
  });
});

describe('finding', () => {
  it('puts the best answer first, and always offers to search the transactions, last', () => {
    expect(labels('tax')[0]).toBe('Tax year');
    expect(labels('import')[0]).toBe('Import');
    for (const q of ['tax', 'isa', 'zzz']) expect(labels(q).at(-1)).toBe(`Search transactions for ‘${q}’`);
    expect(labels('zzz')).toHaveLength(1);
    expect(labels('').some((l) => l.startsWith('Search transactions'))).toBe(false);
    expect(labels('   ')).toEqual(labels(''));
  });

  it('needs every word, in any order and any case', () => {
    expect(goes('ISA example')).toBe('/accounts/isa');
    expect(labels('isa zzz')).toHaveLength(1);
  });

  it('sends exactly what was typed to the transactions', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }).filter((s) => s.trim() !== ''), (q) => {
        const run = rows({}, q).at(-1)!.run;
        expect(run.kind).toBe('go');
        const url = new URL((run as { to: string }).to, 'http://app.example');
        expect(url.pathname).toBe('/transactions');
        expect([...url.searchParams]).toEqual([['q', q.trim()]]);
      }),
    );
  });
});

describe('no amount is ever in it', () => {
  /** An amount of any size as the app or a document writes it. */
  const amount = fc.integer({ min: -99_999_999, max: 99_999_999 }).chain((p) => fc.constantFrom(formatMoney(p / 100), formatMoney(p / 100, { sign: true }), formatMoney(Math.trunc(p / 100), { decimals: 0 }), `£${Math.abs(p / 100)}`));

  it('whatever is in the names it is given, in privacy mode or out of it', () => {
    fc.assert(
      fc.property(amount, amount, fc.boolean(), fc.constantFrom('', 'paid', 'example', 'isa'), (a, b, privacy, query) => {
        const markup = html(
          {
            privacy,
            accounts: [{ id: 'main', name: `Example ${a} saver`, type: 'savings', status: 'open' }],
            companies: [{ id: 'example-studio', name: `Example ${b} Ltd` }],
            imports: [{ id: 'imp_1', name: `paid ${a} for ${b}.pdf`, status: 'review' }],
            proposals: [{ id: 'prop_1', title: `Paid ${b}: link ${a} to the ISA` }],
          },
          query,
        );
        expect(/.{0,30}[£].{0,30}/.exec(markup)?.[0]).toBeUndefined();
        const words = markup.replace(/<[^>]+>/g, '\n');
        expect(figureParts(words).filter((p) => p.figure)).toEqual([]);
      }),
    );
  });

  it('nor an amount you type, which it still searches for', () => {
    for (const typed of ['£1,234.56', '-£20', '1,234.56', '12.50', 'US$5']) {
      const markup = html({}, typed);
      expect(shown(markup), typed).toContain('Search transactions for what you typed');
      expect(figureParts(shown(markup).replace(/<[^>]+>/g, '\n')).filter((p) => p.figure), typed).toEqual([]);
      // Privacy mode blurs it in the field.
      expect(markup, typed).toMatch(/<input[^>]*class="[^"]*\bsensitive\b/);
      expect(goes(typed), typed).toBe(`/transactions?q=${encodeURIComponent(typed)}`);
    }
    expect(html({}, 'tesco')).not.toMatch(/<input[^>]*class="[^"]*\bsensitive\b/);
  });

  it('nor a number long enough to be an account’s or a card’s', () => {
    expect(safeName('Statement 12345678 Oct.pdf')).toBe('Statement ••• Oct.pdf');
    expect(safeName('sort code 00-00-00')).toBe('sort code •••');
    expect(safeName('card 0000 0000 0000 0000')).toBe('card •••');
    expect(html({ imports: [{ id: 'imp_1', name: 'Statement_12345678.pdf', status: 'review' }] })).not.toContain('12345678');
    // Underscored/dotted/spaced card numbers, sort codes, trailing currencies and grouped whole numbers are redacted too.
    for (const bad of ['Card_1234_5678_9012_3456', 'Acc_40_12_34_12345678', 'Paid 500 GBP', 'Owed 1,234', '500€', '¥5000', '£.50']) {
      expect(safeName(bad), bad).not.toMatch(/1234|40_12_34|500|5000|\.50/);
    }
    // Dates, tax years and short numbers say which file it is.
    for (const name of ['Statement 20261024.pdf', 'Screenshot_20261024.png', 'P60 2025-2026.pdf', 'Statement 2026-10-24.pdf', 'IMG_0001.png', 'Account 4821']) expect(safeName(name), name).toBe(name);
  });
});

describe('the box', () => {
  it('is a combobox that names its list, its marked row and its groups', () => {
    const markup = html({}, 'isa');
    const at = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(/<input[^>]*>/.exec(markup)![0])?.[1];
    expect(at('role')).toBe('combobox');
    expect(at('aria-expanded')).toBe('true');
    expect(markup).toMatch(new RegExp(`id="${at('aria-controls')}"[^>]*role="listbox"`));
    const selected = [...markup.matchAll(/<div id="([^"]+)" role="option" aria-selected="true"/g)].map((m) => m[1]);
    expect(selected).toEqual([at('aria-activedescendant')]);
    const headings = [...markup.matchAll(/role="group" aria-labelledby="([^"]+)"/g)].map((m) => m[1]!);
    expect(headings.length).toBeGreaterThan(1);
    // An id with a space in it would name two things that are not there.
    for (const id of headings) expect(id.includes(' ') || !markup.includes(`id="${id}"`), id).toBe(false);
  });
});

describe('its keys', () => {
  it('↑ and ↓ go round, Home and End go to the ends, and other keys are left alone', () => {
    expect([moveTo('ArrowDown', 0, 3), moveTo('ArrowDown', 2, 3), moveTo('ArrowUp', 0, 3), moveTo('Home', 2, 3), moveTo('End', 0, 3)]).toEqual([1, 0, 2, 0, 2]);
    expect(moveTo('a', 0, 3)).toBeNull();
    expect(moveTo('ArrowDown', 0, 0)).toBeNull();
  });

  it('⌘K or Ctrl+K opens it, but not held, with another key, or where a Mac’s field uses it', () => {
    const key = (over: Partial<Parameters<typeof isPaletteShortcut>[0]>) => ({ key: 'k', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, ...over });
    const page = { mac: false, editing: false };
    expect(isPaletteShortcut(key({ ctrlKey: true }), page)).toBe(true);
    expect(isPaletteShortcut(key({ metaKey: true }), page)).toBe(true);
    // Caps lock on.
    expect(isPaletteShortcut(key({ key: 'K', ctrlKey: true }), page)).toBe(true);
    expect(isPaletteShortcut(key({ ctrlKey: true }), { mac: false, editing: true })).toBe(true);
    expect(isPaletteShortcut(key({ metaKey: true }), { mac: true, editing: true })).toBe(true);
    expect(isPaletteShortcut(key({ ctrlKey: true }), { mac: true, editing: true })).toBe(false);
    for (const over of [{}, { ctrlKey: true, repeat: true }, { ctrlKey: true, shiftKey: true }, { ctrlKey: true, altKey: true }, { ctrlKey: true, metaKey: true }, { ctrlKey: true, isComposing: true }, { key: 'j', ctrlKey: true }]) expect(isPaletteShortcut(key(over), page), JSON.stringify(over)).toBe(false);
  });
});

describe('the menu', () => {
  it('names a single company, and says Company for several', () => {
    const company = (companies: PaletteData['companies']) => menuFor({ earmarks: true, companies }).find((p) => p.match === '/company/');
    expect(company(DATA.companies.slice(0, 1))).toMatchObject({ to: '/company/example-studio', label: 'Example Studio Ltd' });
    expect(company(DATA.companies)).toMatchObject({ to: '/company/example-studio', label: 'Company' });
    expect(company([])).toBeUndefined();
  });
});
