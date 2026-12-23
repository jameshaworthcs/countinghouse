// Any live feed (src/server/feeds/driver.ts): a driver reads one provider, and the service does the rest.
// What a new one reads is never recorded by itself, several feeds stand for several accounts, and
// Trading 212's routes and work area are as they were. Synthetic values only; nothing leaves the test.

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { estateOn } from '../src/server/analytics/estate';
import { investments } from '../src/server/analytics/investments';
import { loadConfig } from '../src/server/config';
import { FeedError, recordingOf, type FeedDriver } from '../src/server/feeds/driver';
import { liveFor, liveList } from '../src/server/feeds/live';
import { recordIfDue, toBalance } from '../src/server/feeds/record';
import { LiveFeedService, MIN_REFRESH_GAP_MS } from '../src/server/feeds/service';
import { Trading212Client, type T212Config } from '../src/server/feeds/trading212';
import { Trading212Driver } from '../src/server/feeds/trading212-driver';
import { nowISO } from '../src/server/fsutil';
import { today } from '../src/shared/dates';
import { FEED_IDS, isRecordedFeed, type FeedReading } from '../src/shared/feeds';
import { AccountSchema, type Account, type BalanceSnapshot, type HoldingsSnapshot } from '../src/shared/schema';

const CFG: T212Config = { apiKey: 'example-key', apiSecret: 'example-secret', environment: 'demo', watchedSeconds: 15, backgroundMinutes: 15, quietMinutes: 180 };
const stamp = '2027-01-01T00:00:00Z';
const account = (a: Partial<Account> & { id: string }): Account => AccountSchema.parse({ name: a.id, type: 'gia', createdAt: stamp, updatedAt: stamp, ...a });

const reading = (feed: string, accountId: string | null, totalValue: number, at: string): FeedReading => ({ feed, at, accountId, currency: 'GBP', totalValue, cash: { free: totalValue, inPies: 0, reserved: 0 }, investments: { value: 0, cost: 0, unrealisedGain: 0, realisedGain: 0 }, holdings: [] });

/** A made-up provider's driver, that says nothing of recording unless told to. */
function driver(id: string, accountId: string | null, o: { value?: () => number; recording?: 'auto' | 'draft'; fail?: () => FeedError | undefined } = {}): FeedDriver & { reads: number } {
  return {
    id,
    name: `Example ${id}`,
    cadence: { watchedSeconds: 30, backgroundMinutes: 60, quietMinutes: 600 },
    ...(o.recording ? { recording: o.recording } : {}),
    reads: 0,
    read(ctx) {
      this.reads++;
      const failed = o.fail?.();
      return failed ? Promise.reject(failed) : Promise.resolve(reading(id, accountId, o.value?.() ?? 1000, ctx.at));
    },
    check: () => ({ ok: true }),
    link: (_last4, accounts) => (accountId && accounts.some((a) => a.id === accountId) ? { accountId } : { accountId: null, problem: `No account for ${id}.` }),
  };
}

/** A store that notes every write asked of it. */
function spyStore(accounts: Account[]) {
  const writes: string[] = [];
  const balances: BalanceSnapshot[] = [];
  return {
    writes,
    accounts,
    transactions: () => [],
    balances: (id: string) => balances.filter((b) => b.accountId === id),
    holdings: (): HoldingsSnapshot[] => [],
    addBalances: (b: BalanceSnapshot[], message: string) => {
      writes.push(message);
      balances.push(...b);
      return Promise.resolve(b.length);
    },
    addHoldings: (h: HoldingsSnapshot[], message: string) => {
      writes.push(message);
      return Promise.resolve(h.length);
    },
  };
}

describe('what becomes of what a driver reads', () => {
  it('is a draft unless it says otherwise, and "auto" is only for a feed the owner approved', () => {
    expect(recordingOf({ id: 'example-broker' })).toBe('draft');
    expect(recordingOf({ id: 'trading-212' })).toBe('draft');
    expect(recordingOf(new Trading212Driver(CFG, '/nowhere'))).toBe('auto');
    expect(() => recordingOf({ id: 'example-broker', recording: 'auto' })).toThrow(/may not record its readings by itself/);
    expect(FEED_IDS).toEqual(['trading-212']);
    expect(isRecordedFeed('example-broker')).toBe(false);
  });

  it('cannot be a recorded valuation at all, even handed to the recording', async () => {
    const r = { ...reading('example-broker', 'example-invest', 1000, '2027-03-03T12:00:00+00:00'), accountId: 'example-invest', check: { ok: true } };
    expect(() => toBalance(r)).toThrow(/not recorded without a review/);
    const store = spyStore([account({ id: 'example-invest' })]);
    await expect(recordIfDue(store, r)).rejects.toThrow(/not recorded/);
    expect(store.writes).toEqual([]);
  });
});

describe('several feeds', () => {
  let dir: string;
  let now: number;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-drivers-'));
    now = Date.parse('2027-03-03T12:00:00Z');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const accounts = [account({ id: 'example-one' }), account({ id: 'example-two' })];

  it('a new feed keeps its readings in a work area of its own, and records none of them', async () => {
    const store = spyStore(accounts);
    const d = driver('example-broker', 'example-one');
    // Recording asked for outright, as for Trading 212's in a serving instance.
    const feeds = new LiveFeedService(store, dir, undefined, { drivers: [d], record: true, now: () => now });
    await feeds.init();
    const seen: FeedReading[] = [];
    feeds.on('reading', (r: FeedReading) => seen.push(r));
    for (let i = 0; i < 3; i++) {
      await feeds.refresh('example-broker');
      now += 2 * 3600_000;
    }
    expect(d.reads).toBe(3);
    expect(seen.map((r) => r.feed)).toEqual(['example-broker', 'example-broker', 'example-broker']);
    expect(store.writes).toEqual([]);
    expect(await readdir(path.join(dir, 'feeds'))).toEqual(['example-broker']);
    expect(feeds.status('example-broker')).toMatchObject({ id: 'example-broker', name: 'Example example-broker', configured: true, recording: 'draft', accountId: 'example-one', intervals: { watchedSeconds: 30, backgroundMinutes: 60, quietMinutes: 600 } });
    expect(feeds.status('example-broker').lastRecorded).toBeUndefined();
    expect(feeds.today('example-broker').points).toHaveLength(3);
    // Trading 212's is first in the list, set up or not, and is no part of this one.
    expect(feeds.statuses().map((s) => [s.id, s.configured])).toEqual([['trading-212', false], ['example-broker', true]]);
    expect(feeds.configured).toBe(false);
    expect([feeds.knows('trading-212'), feeds.knows('example-broker'), feeds.knows('example-other')]).toEqual([true, true, false]);
  });

  it('one that would record by itself is refused before it is asked for anything', () => {
    const d = driver('example-broker', 'example-one', { recording: 'auto' });
    expect(() => new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [d] })).toThrow(/may not record/);
    expect(d.reads).toBe(0);
    expect(() => new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [driver('a', null), driver('a', null)] })).toThrow(/not a name/);
    expect(() => new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [driver('../data', null)] })).toThrow(/not a name/);
  });

  it('stand for an account each today, the newer when two read the same one', async () => {
    const one = driver('one', 'example-one', { value: () => 1100 });
    const two = driver('two', 'example-two', { value: () => 2200 });
    const again = driver('again', 'example-one', { value: () => 1111 });
    const feeds = new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [one, two, again], now: () => now });
    await feeds.refresh('one');
    await feeds.refresh('two');
    expect(feeds.liveOverrides().map((l) => [l.accountId, l.value, l.feed])).toEqual([['example-one', 1100, 'Example one'], ['example-two', 2200, 'Example two']]);
    now += 60_000;
    await feeds.refresh('again');
    expect(liveFor(feeds.liveOverrides(), 'example-one')).toMatchObject({ value: 1111, feed: 'Example again' });
    expect(feeds.liveOverrides()).toHaveLength(2);
    expect(feeds.liveOverride()).toBeUndefined();
    expect(liveList(undefined)).toEqual([]);
  });

  it('one that fails says so and backs off, and the others go on', async () => {
    let failing: FeedError | undefined = new FeedError('Example is away.', 500);
    const bad = driver('bad', 'example-one', { fail: () => failing });
    const good = driver('good', 'example-two');
    const changes: string[] = [];
    const feeds = new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [bad, good], now: () => now, onStateChange: (c) => changes.push(`${c.feed} ${c.ok}`) });
    await feeds.refresh('bad');
    await feeds.refresh('good');
    expect(feeds.status('bad')).toMatchObject({ failures: 1, lastError: 'Example is away.' });
    expect(feeds.status('good').failures).toBe(0);
    now += MIN_REFRESH_GAP_MS + 1000;
    await feeds.refresh('bad');
    expect(bad.reads).toBe(1);
    // A rate limit is no failure: it waits for the reset.
    now += 3600_000;
    failing = new FeedError('Too many.', 429, now + 60_000);
    await feeds.refresh('bad');
    expect(feeds.status('bad').failures).toBe(1);
    now += 61_000;
    failing = undefined;
    await feeds.refresh('bad');
    expect(feeds.status('bad')).toMatchObject({ failures: 0 });
    expect(changes).toEqual(['bad false', 'good true', 'bad true']);
  });

  it('a feed with no orders to read says so', async () => {
    const feeds = new LiveFeedService(spyStore(accounts), dir, undefined, { drivers: [driver('one', 'example-one')], imports: { create: () => Promise.reject(new Error('never')), listPending: () => [], getPending: () => undefined, get: () => Promise.resolve(undefined), work: { readFile: () => Promise.reject(new Error('never')) } } });
    await expect(feeds.syncOrders('one')).rejects.toThrow(/no orders to read/);
    await expect(feeds.syncOrders('two')).rejects.toThrow(/not set up/);
  });
});

describe('Trading 212’s, on the driver', () => {
  it('links, checks and reads as it did, and its client is asked nothing by being made', () => {
    let asked = 0;
    const client = new Trading212Client(CFG, { fetch: (() => Promise.reject(new Error(`asked ${++asked}`))) as unknown as typeof fetch });
    const d = new Trading212Driver(CFG, '/nowhere', { client });
    expect(d.cadence).toEqual({ watchedSeconds: 15, backgroundMinutes: 15, quietMinutes: 180 });
    expect(d.link('5432', [account({ id: 'example-invest', institutionId: 'trading-212', last4: '5432' })])).toEqual({ accountId: 'example-invest' });
    expect(d.link('5432', []).problem).toMatch(/ends in 5432/);
    expect(d.status()).toEqual({ environment: 'demo' });
    expect(asked).toBe(0);
  });
});

describe('live values for more than one account', () => {
  it('each stands in the estate and Investments for its own account alone', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'finance-live-many-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    const app = await createApp(config, { version: 'test', env: {}, inbox: false });
    try {
      const { store, analytics } = app.ctx;
      for (const id of ['example-one', 'example-two', 'example-three']) await store.upsertAccount(account({ id }));
      await store.addBalances(['example-one', 'example-two', 'example-three'].map((accountId, i) => ({ id: `bal_00000000000000b${i}`, accountId, date: today(), balance: 100 * (i + 1), currency: 'GBP', kind: 'statement' as const, source: {}, createdAt: nowISO() })), 'balances');
      const live = [
        { accountId: 'example-one', value: 150, at: nowISO(), feed: 'Example One' },
        { accountId: 'example-two', value: 250, at: nowISO(), feed: 'Example Two' },
      ];
      expect(estateOn(store, analytics.engine, today(), live).total).toBe(700);
      expect(estateOn(store, analytics.engine, today(), live[0]).total).toBe(650);
      expect(investments(store, analytics.engine, live).totals.value).toBe(700);
      const summary = analytics.summary({}, live);
      expect(summary.estate.value).toBe(700);
      expect(summary.live!.map((l) => l.feed)).toEqual(['Example One', 'Example Two']);
      expect(analytics.accountSummaries(live).map((a) => a.balance)).toEqual([150, 250, 300]);
      // Not kept for the next call without them.
      expect(analytics.accountSummaries().map((a) => a.balance)).toEqual([100, 200, 300]);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
