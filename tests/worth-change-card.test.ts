// The Overview's "Why your total changed" as its page shows it (docs/FORMULAS.md §9): every amount hidden
// in privacy mode, what is unexplained said even at nothing, and each reason in words. All data is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorthChangeItem, WorthChangePart, WorthChangeReason, WorthChangeResponse } from '../src/shared/api';
import { itemReason, needsCheck, partNote, paymentsLink, shownParts } from '../src/web/lib/worth-change';

// Tests are type-checked without JSX, so the components come in by a path the checker does not follow.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, ComponentType>;
const [{ WorthChangeCard }, { PrefsProvider }] = await Promise.all([web('components/WorthChange'), web('lib/prefs')]);

beforeAll(() => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
});
afterAll(() => vi.unstubAllGlobals());

const item = (extra: Partial<WorthChangeItem> = {}): WorthChangeItem => ({ reason: 'rows', accountId: 'bank', name: 'Example bank', amount: 10, ...extra });
const part = (id: WorthChangePart['id'], label: string, amount: number, items: WorthChangeItem[] = []): WorthChangePart => ({ id, label, amount, items });
const parts = (unexplained: WorthChangePart): WorthChangePart[] => [part('saved', 'Left over', 1234.5, [item({ amount: 1234.5 })]), part('fromOutside', 'Paid in from outside', 0), part('transfers', 'Transfers that don’t cancel out', 0), part('market', 'Investments and other values', -20), part('coverage', 'Accounts joining or leaving the total', 0, [item({ reason: 'no-rate', noRate: 'USD', amount: 0 })]), unexplained];
const response = (unexplained = part('unexplained', 'Not explained', 0)): WorthChangeResponse => ({ period: { id: '30d', label: 'Past 30 days' }, periods: [], since: '2026-05-31', to: '2026-06-30', start: 5000, end: 6214.5, change: 1214.5, income: 2000, spending: 765.5, complete: true, estimated: false, parts: parts(unexplained) });

const draw = (client: QueryClient) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider!, null, createElement(WorthChangeCard!)))));
const card = (r: WorthChangeResponse) => {
  const client = new QueryClient();
  client.setQueryData(['worth-change', '30d'], r);
  return draw(client);
};
/** The card once asking for its figures has failed, with those it had before (or none). */
const failed = async (held?: WorthChangeResponse) => {
  // Without retryOnMount, drawing it would count as asking again, and no longer as failed.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const queryKey = ['worth-change', '30d'];
  if (held) client.setQueryData(queryKey, held);
  await client.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error('Example failure')) }).catch(() => undefined);
  expect(client.getQueryState(queryKey)!.status).toBe('error');
  return draw(client);
};

describe('the card', () => {
  it('lists what moved the total, its sum, and nothing unexplained said at £0', () => {
    const text = card(response()).replace(/<[^>]+>/g, '');
    expect(text).toContain('Left over£2,000 in, £766 spent+£1,234.50');
    expect(text).toContain('Not explained£0.00');
    expect(text).toContain('Change£5,000.00 at the end of 31 May 2026, £6,214.50 on 30 Jun 2026+£1,214.50');
    // Nothing in them, and nothing to say: no line.
    expect(text).not.toContain('Transfers');
    expect(text).not.toContain('Paid in from outside');
    // At £0 but with an account left out: a line.
    expect(text).toContain('Accounts joining or leaving the total1 account£0.00');
  });

  it('marks what is unexplained with an icon and words, not colour alone', () => {
    const html = card(response(part('unexplained', 'Not explained', -40, [item({ reason: 'balance-step', amount: -40, from: '2026-05-31', to: '2026-06-20' })])));
    expect(html).toContain('1 account to check');
    expect(html).toContain('lucide-triangle-alert');
  });

  it('raises no warning over pennies from rounding, and still shows them', () => {
    const html = card(response(part('unexplained', 'Not explained', 0.01, [item({ reason: 'rounding', amount: 0.01 })])));
    expect(html).not.toContain('lucide-triangle-alert');
    expect(html).not.toContain('to check');
    expect(html).not.toContain('text-warn-ink');
    expect(html.replace(/<[^>]+>/g, '')).toContain('Not explainedPennies, from rounding+£0.01');
  });

  it('keeps its figures when asking again fails, and says so with a way to retry', async () => {
    const html = await failed(response());
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).toContain('Couldn’t refresh, so these figures may be out of date.Try again');
    expect(text).toContain('Change£5,000.00 at the end of 31 May 2026');
    expect(html).not.toContain('role="alert"');
    expect(card(response())).not.toContain('Couldn’t refresh');
  });

  it('shows the error in place of figures only when it has none', async () => {
    const html = await failed();
    expect(html).toContain('role="alert"');
    expect(html).toContain('Example failure');
    expect(html).not.toContain('Couldn’t refresh');
  });

  it('hides every amount in privacy mode', () => {
    const html = card(response());
    const outside = html.replace(/<span class="sensitive[^"]*">[^<]*<\/span>/g, '');
    expect(html).toContain('£1,214.50'.replace('£', '+£'));
    expect(outside).not.toMatch(/£/);
  });
});

describe('the words', () => {
  const REASONS: WorthChangeReason[] = ['valued', 'live', 'prices', 'between-valuations', 'before-valuation', 'not-valued', 'other-side-later', 'other-side-earlier', 'other-side-not-counted', 'other-side-not-in-value', 'other-side-missing', 'rates-differ', 'shares-differ', 'amounts-differ', 'data-starts', 'opened', 'closed', 'no-data', 'no-rate', 'stated-interest', 'balance-step', 'possible-copy', 'rounding', 'other'];

  it('say every reason in one short line, with no amount in it', () => {
    for (const reason of REASONS) {
      const said = itemReason(item({ reason, from: '2026-05-31', to: '2026-06-20', noRate: 'USD', other: { accountId: 'saver', name: 'Example saver' } }));
      expect(said, reason).toBeTruthy();
      expect(said!.length, reason).toBeLessThan(100);
      expect(said, reason).not.toMatch(/£|undefined/);
    }
    expect(itemReason(item())).toBeUndefined();
    expect(itemReason(item({ reason: 'closed', amount: -5, to: '2026-06-20' }))).toBe('Closed 20 Jun 2026 still holding this');
    expect(itemReason(item({ reason: 'closed', amount: 5, to: '2026-06-20' }))).toBe('Closed 20 Jun 2026 still owing this');
  });

  it('link to the payments an amount is from, over its own days', () => {
    const r = { since: '2026-05-31', to: '2026-06-30' };
    expect(paymentsLink(item(), r, 'saved')).toBe('/transactions?accounts=bank&from=2026-06-01&to=2026-06-30&transfers=exclude');
    expect(paymentsLink(item({ reason: 'balance-step', from: '2026-06-03', to: '2026-06-20' }), r, 'unexplained')).toBe('/transactions?accounts=bank&from=2026-06-04&to=2026-06-20');
    expect(paymentsLink(item({ reason: 'rounding' }), r, 'unexplained')).toBeUndefined();
  });

  it('count only accounts with a gap, not those with pennies from rounding', () => {
    const rounding = item({ reason: 'rounding', accountId: 'joint', amount: 0.01 });
    const pennies = part('unexplained', 'Not explained', 0.02, [rounding, { ...rounding, accountId: 'other' }]);
    expect([needsCheck(pennies), partNote(pennies)]).toEqual([false, 'Pennies, from rounding']);
    for (const reason of ['balance-step', 'possible-copy', 'other'] as const) {
      // A penny too: it is the reason that counts, not the size.
      const gap = part('unexplained', 'Not explained', 0.02, [item({ reason, amount: 0.01 }), rounding]);
      expect([needsCheck(gap), partNote(gap)], reason).toEqual([true, '1 account to check']);
    }
    const nothing = part('unexplained', 'Not explained', 0);
    expect([needsCheck(nothing), partNote(nothing)]).toEqual([false, undefined]);
    expect(needsCheck(part('market', 'Investments and other values', 5, [item({ reason: 'valued' })]))).toBe(false);
  });

  it('count each account once', () => {
    expect(partNote(part('unexplained', 'Not explained', 0, [item(), item({ amount: -10 })]))).toBe('1 account to check');
    expect(shownParts([part('interest', 'Interest added to loans', 0), part('unexplained', 'Not explained', 0)]).map((p) => p.id)).toEqual(['unexplained']);
  });
});
