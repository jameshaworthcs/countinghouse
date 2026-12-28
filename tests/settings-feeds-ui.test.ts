// What Settings, Accounts and Investments say of feeds, market data, models and joint accounts, rendered to
// markup as the browser first draws them: opt-ins that are off until you turn them on, who does a piece of
// model work and whether it has been tested, your share of a joint account, a value carried forward, and
// what privacy mode leaves readable. Every name and figure here is invented.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import type { FeedOrdersSyncResponse, MarketDataStatus } from '../src/shared/feeds';
import type { ProviderStatusView } from '../src/shared/providers';
import { SettingsSchema, type Settings } from '../src/shared/schema';
import { PROMPT_VERSION, PROMPT_VERSION_EVERYTHING } from '../src/server/ingest/prompt';
import { isDestinationApproved } from '../src/server/models/registry';
import type { TaskChoiceInput } from '../src/shared/tasks';
import { figureParts } from '../src/web/lib/privacy';

type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, unknown>;
const mod: Record<string, Record<string, unknown>> = {};

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  const files = { transactions: 'pages/Transactions.tsx', market: 'components/MarketData.tsx', feed: 'components/LiveFeed.tsx', models: 'components/ModelsCard.tsx', forms: 'components/AccountForms.tsx', captions: 'components/AccountCaptions.tsx', settings: 'pages/Settings.tsx', categorise: 'pages/Categorise.tsx', earmarks: 'pages/Earmarks.tsx', setAside: 'components/Earmarks.tsx', doer: 'lib/models.ts', data: 'lib/data.tsx', prefs: 'lib/prefs.tsx' };
  await Promise.all(Object.entries(files).map(async ([k, f]) => (mod[k] = await web(f))));
});

const settings = (over: Partial<Settings> = {}): Settings => ({ ...SettingsSchema.parse({}), ...over });
/** A component as the page first draws it, inside the app's data. */
function draw(file: string, name: string, props: Record<string, unknown>, data: [unknown[], unknown][] = [], s = settings(), path = '/'): string {
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [], settings: s, profile: {} });
  client.setQueryData(['company-accounts'], []);
  for (const [key, value] of data) client.setQueryData(key, value);
  const page: ReactNode = createElement(mod[file]![name] as Any, props);
  const app = createElement(mod.data!.DataProvider as Any, { fallback: 'loading' }, page);
  return renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [path] }, createElement(QueryClientProvider, { client }, createElement(mod.prefs!.PrefsProvider as Any, null, app))));
}
const text = (html: string) =>
  pieces(html)
    .map((p) => p.text)
    .join('')
    .replace(/\s+/g, ' ');
const leaks = (html: string) => pieces(html).flatMap((p) => (!p.hidden && !p.open && figureParts(p.text).some((x) => x.figure) ? [p.text] : []));
/** The switches, by their label: on or off. */
const switches = (html: string) => Object.fromEntries([...html.matchAll(/<label class="flex cursor-pointer[^>]*>(.*?)<\/label>/gs)].map((m) => [text(/<span class="text-sm[^>]*>(.*?)<\/span>/s.exec(m[1]!)![1]!), /aria-checked="(true|false)"/.exec(m[1]!)![1] === 'true']));

describe('public market data', () => {
  const status = (over: Partial<MarketDataStatus> = {}): MarketDataStatus => ({
    enabled: false,
    fx: { enabled: false, provider: 'Frankfurter', series: [{ currency: 'USD', latest: '2026-12-22' }, { currency: 'EUR', latest: null }] },
    prices: { enabled: false, provider: 'Example Prices', series: [{ instrumentId: 'x', name: 'Example World Fund', code: 'GB00BD3RZ582', latest: null }], withoutCode: [{ instrumentId: 'y', name: 'Example Old Fund' }] },
    ...over,
  });
  const card = (s: MarketDataStatus) => draw('market', 'MarketDataCard', {}, [[['feeds', 'market-data'], s]]);
  const refresh = (html: string) => /<button\b([^>]*)>(?:(?!<\/button>).)*Refresh market data<\/button>/s.exec(html)![1]!;

  it('is off, says what would leave, and cannot be refreshed until a part is on', () => {
    const html = card(status());
    expect(switches(html)).toEqual({ 'Daily exchange rates': false, 'Daily fund and ETF prices': false });
    expect(refresh(html)).toContain('disabled=""');
    expect(text(html)).toContain('Only public codes leave this machine');
    expect(text(html)).toContain('Never a balance, units held, an account or your name');
    // Every code, whoever it is asked of, and the fund nothing is asked about.
    for (const said of ['USD', 'EUR', 'GB00BD3RZ582', '1 of 2 recorded, each to 22 Dec 2026 or later', 'Nothing recorded yet for 1 fund', 'Example Old Fund']) expect(text(html)).toContain(said);
    expect(refresh(card(status({ enabled: true, fx: { ...status().fx, enabled: true } })))).not.toContain('disabled=""');
  });

  it('turns one part on without waking the other', () => {
    const withMarketData = mod.market!.withMarketData as (was: Settings['marketData'], now: { fx: boolean; prices: boolean }, part: string, on: boolean) => Settings['marketData'];
    // Prices were left on under a switch that is off: turning exchange rates on leaves them off.
    expect(withMarketData({ enabled: false, prices: { enabled: true }, fx: { currencies: ['USD'] } }, { fx: false, prices: false }, 'fx', true)).toEqual({ enabled: true, fx: { currencies: ['USD'], enabled: true }, prices: { enabled: false } });
    expect(withMarketData({ enabled: true, fx: { enabled: true } }, { fx: true, prices: false }, 'fx', false)).toEqual({ enabled: false, fx: { enabled: false }, prices: { enabled: false } });
  });

  it('says what a refresh did', () => {
    const words = mod.market!.refreshWords as (r: unknown) => string;
    const none = { dryRun: false, asked: [], written: [], known: 0, rejected: [], failed: [] };
    expect(words(none)).toContain('up to date');
    expect(words({ ...none, asked: [{}] })).toBe('Nothing new was published.');
    expect(words({ ...none, asked: [{}], written: [{ code: 'USD', points: 20 }, { code: 'USD', points: 3 }, { code: 'EUR', points: 1 }] })).toBe('24 new days recorded for 2 codes.');
  });
});

describe('Trading 212 orders', () => {
  const result: FeedOrdersSyncResponse = { created: 12, skipped: 9, importId: 'imp_x', left: { recorded: 4, waiting: 1, leftOutByYou: 2, notFilled: 2, notTrades: 0 }, partFilled: [{ orderId: '1', date: '2026-11-03', ticker: 'VUSA', side: 'buy', units: 1234.56 }], more: true };

  it('counts what was read and why the rest was left, and links the draft where it is reviewed', () => {
    const html = draw('feed', 'OrdersSynced', { r: result });
    expect(text(html)).toContain('12 filled orders to review');
    expect(text(html)).toContain('9 orders left out: 4 recorded already, 1 waiting in another import, 2 left out by you before, 2 never filled.');
    expect(text(html)).not.toContain('not trades');
    expect(text(html)).toContain('There is more history to read');
    expect(html).toContain('href="/import/imp_x"');
    // Units held are yours.
    expect(pieces(html).filter((p) => p.text.includes('1,234.56')).every((p) => p.hidden)).toBe(true);
  });

  it('offers no draft when there is none', () => {
    const html = draw('feed', 'OrdersSynced', { r: { ...result, created: 0, partFilled: [], importId: undefined, more: false } });
    expect(text(html)).toContain('No new orders');
    expect(html).not.toContain('href=');
  });
});

describe('a pension flexibly accessed', () => {
  it('names the allowance it triggers, which is the law’s and stays readable', () => {
    const html = draw('settings', 'FlexiblyAccessedField', { value: undefined, onChange: () => undefined });
    expect(text(html)).toContain('Money Purchase Annual Allowance');
    expect(html).toMatch(/data-public="true"[^>]*>£10,000</);
    expect(html).toMatch(/<input[^>]*type="date"/);
    expect(leaks(html)).toEqual([]);
  });
});

const provider = (id: string, locality: 'local' | 'external', destination: string, label: string): ProviderStatusView => ({ id, label, driver: 'openai-compat', locality, destination, destinationKey: destination.toLowerCase(), billing: 'local', capabilities: { vision: true, pdfNative: false, structuredOutput: true, tools: [], hostTools: true, streaming: false, reasoning: 'none', fileMode: 'inline' }, available: true, detail: '', personalApproved: true, models: [{ id: 'example-1', label: 'Example 1' }] });
const PROVIDERS = [provider('inference', 'local', 'this machine', 'Local model (this machine)'), provider('example-cloud', 'external', 'Example Cloud', 'Example Cloud models')];
const withTasks = (tasks: Partial<Record<string, TaskChoiceInput>>, allowedDestinations = ['example cloud']) => settings({ models: { tasks: tasks, allowedDestinations } });

describe('who does a piece of model work', () => {
  const doerOf = (s: Settings, providers: ProviderStatusView[] | undefined) => (mod.doer!.doerOf as (t: string, s: Settings, p: unknown) => { name: string; local: boolean; destination?: string } | undefined)('suggest-categories', s, providers);
  const where = (d: unknown) => (mod.doer!.doerWhere as (d: unknown) => string)(d);

  it('is the local model until an outside provider is both allowed and picked', () => {
    expect(doerOf(settings(), PROVIDERS)).toMatchObject({ name: 'the local model', local: true });
    // Picked without the permission: it still would not run there.
    expect(doerOf(withTasks({ 'suggest-categories': { engine: 'example-cloud', model: 'example-1' } }), PROVIDERS)).toMatchObject({ local: true });
    expect(doerOf(withTasks({ 'suggest-categories': { allowExternal: true } }), PROVIDERS)).toMatchObject({ local: true });
    const outside = doerOf(withTasks({ 'suggest-categories': { allowExternal: true, engine: 'example-cloud', model: 'example-1' } }), PROVIDERS);
    expect(outside).toMatchObject({ name: 'Example Cloud models', model: 'example-1', local: false, destination: 'Example Cloud' });
    expect(where(outside)).toBe(', which sends them to Example Cloud');
    expect(where(doerOf(settings(), PROVIDERS))).toBe(', on your own machines');
  });

  const chosen = (allowed: string[]) => withTasks({ 'suggest-categories': { allowExternal: true, engine: 'example-cloud', model: 'example-1' }, 'suggest-earmarks': { allowExternal: true, engine: 'example-cloud', model: 'example-1' } }, allowed);

  it('sends nothing to a provider you chose until its destination is allowed too, and never says it does', () => {
    const held = doerOf(chosen([]), PROVIDERS);
    expect(held).toMatchObject({ local: false, held: true });
    expect(where(held)).toBe('');
    expect((mod.doer!.doerHeld as (d: unknown) => string)(held)).toBe('Nothing is sent to Example Cloud until you allow personal data to go there in Settings → Models.');
    expect(doerOf(chosen(['example cloud']), PROVIDERS)).not.toHaveProperty('held');
    // Another destination allowed is not this one.
    expect(doerOf(chosen(['Anthropic']), PROVIDERS)).toHaveProperty('held', true);
  });

  it('says the same on To categorise and Set aside, and offers no button that could only be refused', () => {
    const system: [unknown[], unknown] = [['system'], { providers: PROVIDERS, engines: [] }];
    const draws = (s: Settings) => [
      draw('categorise', 'SuggestCategories', {}, [system, [['suggest-categories'], { waiting: 4, running: false, last: null }]], s),
      draw('earmarks', 'SuggestDecisions', {}, [system, [['earmarks-suggest'], { enabled: true, available: true, waiting: 4, running: false, last: null }]], s),
    ];
    for (const html of draws(chosen([]))) {
      expect(text(html)).toContain('not allowed to yet. Nothing is sent to Example Cloud until you allow personal data to go there in Settings → Models.');
      expect(text(html)).not.toContain('sends them to');
      expect(html).toMatch(/<button[^>]*disabled=""/);
    }
    for (const html of draws(chosen(['example cloud']))) {
      expect(text(html)).toContain('which sends them to Example Cloud');
      expect(html).not.toMatch(/<button[^>]*disabled=""/);
    }
    // And in Settings, where it is switched on.
    const setting = (s: Settings) => text(draw('setAside', 'EarmarksSettings', {}, [system, [['bootstrap'], { accounts: [], categories: [], institutions: [], earmarks: [{ name: 'Example pot' }], settings: s, profile: {} }]], s));
    expect(setting(chosen([]))).toContain('it does nothing yet. Nothing is sent to Example Cloud until you allow');
    expect(setting(chosen(['example cloud']))).toContain('each payment asked about is sent to Example Cloud.');
    expect(setting(chosen(['example cloud']))).not.toContain('does nothing yet');
  });

  it('knows an allowed destination exactly as the server does', () => {
    const isDestAllowed = mod.doer!.isDestAllowed as (d: { destinationKey: string }, allowed: string[] | undefined) => boolean;
    for (const destinationKey of ['anthropic', 'google-antigravity', 'origin:https://cloud.example', 'example cloud'])
      for (const allowed of [undefined, [], ['Anthropic'], [' anthropic '], ['Google (Antigravity)'], ['google-antigravity'], ['Example Cloud'], ['origin:https://cloud.example']])
        expect(isDestAllowed({ destinationKey }, allowed), `${destinationKey} in ${JSON.stringify(allowed)}`).toBe(isDestinationApproved({ locality: 'external', destination: 'x', destinationKey }, { models: { tasks: {}, ...(allowed ? { allowedDestinations: allowed } : {}) } }));
  });

  it('claims nothing before the providers are known', () => {
    expect(doerOf(settings(), undefined)).toBeUndefined();
    expect(where(undefined)).toBe('');
    expect((mod.doer!.doerName as (d: unknown) => string)(undefined)).toBe('The model set in Settings → Models');
  });
});

describe('Settings → Models', () => {
  const card = (s: Settings) => draw('models', 'ModelsCard', { s, setS: () => undefined, sys: { providers: PROVIDERS, engines: [] } }, [], s);
  /** One task's part of the card. */
  const task = (html: string, label: string) => {
    const at = html.indexOf(`>${label}</span>`);
    const next = html.indexOf('border-t border-line py-3', at);
    return text(`<div>${html.slice(at + 1, next < 0 ? undefined : html.lastIndexOf('<div', next)).replace(/^[^>]*>/, '')}`.replace(/<\/?[a-z][^>]*>/g, ' '));
  };

  it('keeps suggestions here until you allow an outside provider, and offers none before', () => {
    const html = card(settings());
    expect(switches(html)['Allow an outside provider for this']).toBe(false);
    const said = task(html, 'Suggest categories');
    expect(said).toContain('Off: suggestions stay on your own machines. On: you can choose Example Cloud models (Example Cloud) below');
    expect(said).toContain('stays on this machine');
    expect(said.split('Engine')[1]).not.toContain('Example Cloud models');
    // Only the two suggestion tasks have it, and Set aside's is not listed to someone who has none.
    expect(html.match(/Allow an outside provider for this/g)).toHaveLength(1);
  });

  it('names the provider, the model and where it goes once one does it', () => {
    const allowed = task(card(withTasks({ 'suggest-categories': { allowExternal: true } })), 'Suggest categories');
    expect(allowed).toContain('nothing is sent until you choose an outside provider below');
    expect(allowed.split('Engine')[1]).toContain('Example Cloud models');
    const picked = task(card(withTasks({ 'suggest-categories': { allowExternal: true, engine: 'example-cloud', model: 'example-1' } })), 'Suggest categories');
    expect(picked).toContain('On: Example Cloud models (example-1) does it, so the payments it is asked about are sent to Example Cloud.');
    expect(picked).toContain('sends your data to Example Cloud');
    const held = task(card(withTasks({ 'suggest-categories': { allowExternal: true, engine: 'example-cloud', model: 'example-1' } }, [])), 'Suggest categories');
    expect(held).toContain('On, but Example Cloud models (example-1) does nothing yet: no payment is sent to Example Cloud until you allow personal data to go there above.');
    expect(held).toContain('not allowed to send your data to Example Cloud');
    expect(held).not.toContain('are sent to Example Cloud');
  });

  it('marks a model not tested on a task, and says when one passed', () => {
    const html = card(settings());
    // A pass on another prompt than the one it runs on now is not a pass.
    const read = task(html, 'Read documents');
    expect(read).toContain('Not tested on this prompt');
    expect(read).toContain('vision-extract passed this task’s evaluation on 5 Oct 2026, but on another prompt (extract-15: 99.3% of fields on 40 documents)');
    expect(read).toContain(`It has not been tested on the one it runs on now (${PROMPT_VERSION})`);
    expect(task(card(settings({ extraction: { ...settings().extraction, readEverything: true } })), 'Read documents')).toContain(`the one it runs on now (${PROMPT_VERSION_EVERYTHING})`);
    const tested = (prompt: string) => text(renderToStaticMarkup(createElement(mod.models!.TestedLine as Any, { task: 'read-document', engine: 'inference', model: 'vision-extract', prompt })));
    expect(tested('extract-15')).toContain('vision-extract passed this task’s evaluation on 5 Oct 2026 (extract-15)');
    expect(task(html, 'Suggest categories')).toContain('Not tested');
    expect(task(html, 'Suggest categories')).toContain('has not passed this task’s evaluation');
    expect(task(html, 'Name imports')).toContain('This task has no evaluation yet');
    expect(task(card(withTasks({ 'read-document': { engine: 'example-cloud', model: 'example-1' } })), 'Read documents')).toContain('Not tested');
  });
});

describe('a joint account', () => {
  const shareFrom = (o: string, p = '') => (mod.forms!.shareFrom as (o: string, p: string) => number | undefined)(o, p);

  it('takes a share from 1 to 100 per cent, and nothing else', () => {
    expect([shareFrom('sole'), shareFrom('half'), shareFrom('custom', '25'), shareFrom('custom', '33.33'), shareFrom('custom', '100')]).toEqual([1, 0.5, 0.25, 0.3333, 1]);
    for (const bad of ['', '0', '0.5', '101', 'x', '-5', '1e2', '1.2.3', '5 0', '+25']) expect(shareFrom('custom', bad), bad).toBeUndefined();
  });

  it('keeps what is typed as it is typed, so a slip is refused and never read as another share', () => {
    const typed: string[] = [];
    const field = (percent: string) => mod.forms!.OwnershipField && renderToStaticMarkup(createElement(mod.forms!.OwnershipField as Any, { ownership: 'custom', percent, onOwnership: () => undefined, onPercent: (p: string) => typed.push(p) }));
    for (const slip of ['1e2', '-5']) {
      expect(field(slip)).toContain(`value="${slip}"`);
      expect(field(slip)).toContain('aria-invalid="true"');
      expect(text(field(slip) as string)).toContain('A percentage from 1 to 100, such as 25 or 33.33.');
    }
    expect(field('25')).not.toContain('aria-invalid');
  });

  it('is offered on an account of yours, and never on a company’s', () => {
    const account = (over: Record<string, unknown> = {}) => ({ id: 'a', name: 'Example account', type: 'savings', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, ...over });
    // A dialog is drawn in the browser alone, so what it holds is drawn here without its shell.
    const form = mod.forms!.OwnershipField as Any;
    const html = renderToStaticMarkup(createElement(form, { ownership: 'half', percent: '', onOwnership: () => undefined, onPercent: () => undefined }));
    for (const choice of ['100% (sole)', '50% (joint)', 'Another share (joint)']) expect(text(html)).toContain(choice);
    const caption = (a: unknown, value?: number) => draw('captions', 'ShareCaption', { account: a, ...(value === undefined ? {} : { value }) });
    expect(text(caption(account({ ownershipShare: 0.5 })))).toBe('Your share (50%)');
    expect(text(caption(account({ ownershipShare: 0.3333 }), 1234.5))).toBe('Your share (33.33%): £1,234.50');
    expect(leaks(caption(account({ ownershipShare: 0.3333 }), 1234.5))).toEqual([]);
    expect(caption(account())).toBe('');
    expect(caption(account({ ownershipShare: 0.5, companyId: 'example-studio' }))).toBe('');
  });
});

describe('a value carried forward', () => {
  it('says which holdings it is from, so it is never taken for the platform’s own', () => {
    const words = mod.captions!.estimatedWords as (a: unknown) => string | undefined;
    expect(words({ estimated: true, estimatedFrom: '2026-11-30' })).toBe('Estimated from 30 Nov 2026 holdings');
    expect(words({ estimated: true })).toBe('Estimated');
    expect(words({ estimated: false })).toBeUndefined();
  });
});

it('keeps the transactions cited by an insight in the CSV link', () => {
  const ids = 'tx_0000000000000001,tx_0000000000000002';
  const html = draw('transactions', 'default', {}, [], settings(), `/transactions?ids=${ids}`);
  expect(html).toContain(`ids=${encodeURIComponent(ids)}`);
});

it('carries both amount bounds from a Transactions link into the filtered CSV request', () => {
  const html = draw('transactions', 'default', {}, [], settings(), '/transactions?min=0&max=42.75');
  const href = html.match(/href="([^"]*export.csv[^"]*)"/)![1]!.replaceAll('&amp;', '&');
  const query = new URL(href, 'http://localhost').searchParams;
  expect(query.get('min')).toBe('0');
  expect(query.get('max')).toBe('42.75');
  expect(html).toContain('Remove amount limits');
});

it.each(['abc', '£5', '1,000', 'NaN', '0x10', '１２', '%205', '5%20', '33.333', '1e2', '-1', 'Infinity', '1e309', '999999999999999', '%20'])('ignores invalid amount limits in Transactions links (%s)', (value) => {
  const html = draw('transactions', 'default', {}, [], settings(), `/transactions?min=${value}&max=${value}`);
  expect(html).not.toContain('Remove amount limits');
  expect(html).not.toMatch(/(min|max)=/);
});

it('keeps a valid end date and amount when the other bounds are invalid', () => {
  const html = draw('transactions', 'default', {}, [], settings(), '/transactions?from=2025-02-29&to=2025-03-01&min=abc&max=10');
  expect(html).not.toContain('2025-02-29');
  expect(html).toContain('to=2025-03-01');
  expect(html).toContain('max=10');
  expect(html).not.toContain('At least');
});
