// What the hosted demo's pages show and leave out (FINANCE_PUBLIC_DEMO). All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { inPublicDemo, MENU, menuFor, PARTS } from '../src/web/lib/nav';
import { paletteItems } from '../src/web/lib/palette';

// Tests are type-checked without JSX, so the components come in by a path the checker does not follow.
type Component = ComponentType<Record<string, unknown>>;
const web = (path: string) => {
  const file = `../src/web/${path}`;
  return import(/* @vite-ignore */ file) as Promise<Record<string, Component>>;
};
const [{ DataProvider }, { AlertList }, { DemoNotice }, { FilePickerButton }, { SessionsLink }, { default: Settings }] = await Promise.all([web('lib/data'), web('components/Alerts'), web('components/NotInDemo'), web('components/Upload'), web('components/SessionsLink'), web('pages/Settings')]);

function page(publicDemo: boolean, component: Component | undefined, props: Record<string, unknown>, children?: ReactNode, at = '/'): string {
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [], profile: {}, demo: true, ...(publicDemo ? { publicDemo: true } : {}) });
  client.setQueryData(['company-accounts'], []);
  const inside = createElement(component!, props, ...(children === undefined ? [] : [children]));
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [at] }, createElement(QueryClientProvider, { client }, createElement(DataProvider!, { fallback: 'loading' }, inside))));
}

describe('the places the hosted demo has', () => {
  it('leaves out Ask, imports and agents, and the server’s own settings', () => {
    for (const to of ['/import', '/import#proposals', '/import/', '/ask', '/ask/conv_1', '/sessions', '/sessions/s_1', '/proposals/prop_1', '/company/example-studio/ask', '/assumptions#jobs', '/earmarks#setup', '/settings#extraction', '/settings#feeds', '/settings#access', '/settings#data', '/settings#audit']) expect([to, inPublicDemo(to)]).toEqual([to, false]);
  });

  it('keeps everything else, and a recorded document’s own page', () => {
    for (const to of ['/', '/accounts', '/accounts/ask', '/transactions', '/company/example-studio', '/company/example-studio/vat', '/assumptions', '/assumptions#research', '/settings', '/settings#rules', '/settings#health', '/import/imp_1', '/tax/pay', '/earmarks', '/earmarks#to-check']) expect([to, inPublicDemo(to)]).toEqual([to, true]);
  });

  it('gives the menu and the palette the same places', () => {
    const kept = { earmarks: true, companies: [{ id: 'example-studio', name: 'Example Studio Ltd' }] };
    expect(menuFor({ ...kept, publicDemo: true }).map((p) => p.label)).toEqual(menuFor(kept).map((p) => p.label).filter((l) => !['Import', 'Ask', 'Agent sessions'].includes(l)));
    const items = paletteItems({ ...kept, publicDemo: true, accounts: [], imports: [], proposals: [{ id: 'prop_1', title: 'Link two transfers' }], privacy: false, dark: false });
    const goes = items.flatMap((i) => (i.run.kind === 'go' ? [i.run.to] : []));
    expect(goes.filter((to) => !inPublicDemo(to))).toEqual([]);
    expect(goes).toEqual(expect.arrayContaining([...MENU, ...PARTS].map((p) => p.to).filter((to) => to !== '/company' && inPublicDemo(to))));
    // Switching the theme or privacy mode changes only the visitor's own browser.
    expect(items.filter((i) => i.run.kind !== 'go')).toHaveLength(2);
  });
});

describe('the pages', () => {
  it('say the data is invented and read-only, and where to get a copy', () => {
    const notice = page(true, DemoNotice, { publicDemo: true });
    expect(notice).toContain('Invented data. Read-only.');
    expect(notice).toContain('https://github.com/jameshaworthcs/countinghouse');
    expect(page(false, DemoNotice, { publicDemo: false })).not.toContain('Read-only');
  });

  it('do not ask for what a visitor cannot do', () => {
    const alerts = [
      { id: 'review', level: 'info', title: '2 imports waiting for review', action: { label: 'Review', href: '/import' } },
      { id: 'cap', level: 'warning', title: 'Near the ISA allowance', action: { label: 'Details', href: '/tax' } },
      { id: 'plain', level: 'info', title: 'Something to know' },
    ];
    expect(page(false, AlertList, { alerts })).toContain('waiting for review');
    const shown = page(true, AlertList, { alerts });
    expect(shown).not.toContain('waiting for review');
    expect(shown).toContain('Near the ISA allowance');
    expect(shown).toContain('Something to know');
  });

  it('have no upload button and no link to agent sessions', () => {
    expect(page(false, FilePickerButton, {}, 'Upload')).toContain('Upload');
    expect(page(true, FilePickerButton, {}, 'Upload')).toBe('');
    expect(page(false, SessionsLink, {})).toContain('/sessions');
    expect(page(true, SessionsLink, {})).toBe('');
  });

  it('keep the household’s settings and leave out the server’s', () => {
    const settings = page(true, Settings, {}, undefined, '/settings#health');
    expect(settings).toContain('Data health');
    for (const label of ['Services', 'Audit log', 'Data &amp; git']) expect(settings).not.toContain(label);
    // An address that names one of them opens the first tab.
    expect(page(true, Settings, {}, undefined, '/settings#audit')).toContain('Tax documents');
  });
});
