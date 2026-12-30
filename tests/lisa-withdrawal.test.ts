// What the Investments page says a Lifetime ISA would come to if you took it out today: 75% of it before 60,
// all of it from the day you turn 60 (docs/UK_RULES.md, "Lifetime ISA"). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pieces } from './planning-fixtures';
import { Analytics } from '../src/server/analytics';
import { balanceId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { SettingsSchema } from '../src/shared/schema';

const NOW = '2026-12-15';
const stamp = '2026-01-01T00:00:00+00:00';
type Any = ComponentType<Record<string, unknown>>;
// By a path the checker does not follow: the web app is type-checked by its own project.
const web = async (file: string) => (await import(/* @vite-ignore */ `../src/web/${file}`)) as Record<string, Any>;
let page: Any, DataProvider: Any, PrefsProvider: Any;
let dir: string;

beforeAll(async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }), location: { origin: 'http://localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  page = (await web('pages/Investments.tsx')).default!;
  DataProvider = (await web('lib/data.tsx')).DataProvider!;
  PrefsProvider = (await web('lib/prefs.tsx')).PrefsProvider!;
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${NOW}T12:00:00Z`) });
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-lisa-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The page's words about a Lifetime ISA worth £20,000, for someone born then. */
async function lisaCard(dateOfBirth?: string): Promise<string> {
  const store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([{ id: 'lisa', name: 'Example LISA', type: 'lisa', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
  if (dateOfBirth) await store.setProfile({ ...store.profile, dateOfBirth });
  await store.addBalances([{ id: balanceId('lisa', '2026-12-01', 20_000, 'statement'), accountId: 'lisa', date: '2026-12-01', balance: 20_000, currency: 'GBP', kind: 'statement', dateSource: 'document', source: {}, createdAt: stamp }], 'test');
  store.stopWatching();
  const client = new QueryClient();
  client.setQueryData(['bootstrap'], { accounts: store.accounts, categories: [], institutions: [], earmarks: [], settings: SettingsSchema.parse({}), profile: store.profile });
  client.setQueryData(['company-accounts'], []);
  client.setQueryData(['investments'], JSON.parse(JSON.stringify(new Analytics(store).investments())));
  const app = createElement(DataProvider, { fallback: 'loading' }, createElement(page));
  const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(QueryClientProvider, { client }, createElement(PrefsProvider, null, app))));
  const words = pieces(html).map((p) => p.text).join(' ').replace(/\s+/g, ' ');
  return words.slice(words.indexOf('Bonus received'), words.indexOf('Penalty-free from'));
}

describe('a Lifetime ISA taken out today, on the Investments page', () => {
  it('loses the 25% charge the day before you turn 60', async () => {
    expect(await lisaCard('1966-12-16')).toMatch(/If withdrawn early £15,000\.00 after the 25% charge/);
  });

  it('is all yours from your 60th birthday', async () => {
    for (const born of ['1966-12-15', '1961-03-02']) {
      const said = await lisaCard(born);
      expect(said).toContain('£20,000.00');
      expect(said).toContain('no charge from age 60');
      expect(said).not.toMatch(/25% charge|withdrawn early|£15,000/);
      await rm(path.join(dir, 'data'), { recursive: true, force: true });
    }
  });

  it('keeps the charge for someone younger, and when no date of birth says otherwise', async () => {
    expect(await lisaCard('1990-05-04')).toMatch(/£15,000\.00 after the 25% charge/);
    await rm(path.join(dir, 'data'), { recursive: true, force: true });
    expect(await lisaCard()).toMatch(/£15,000\.00 after the 25% charge/);
  });
});
