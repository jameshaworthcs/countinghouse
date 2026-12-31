// Live updates in a browser with several tabs (src/web/lib/live.ts): one holds the event stream for all of them, and
// another takes over when it goes. The browser is a stand-in: its locks, channels and streams are made here.

import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// By a path the checker does not follow: tests are type-checked without a browser's types.
const file = 'lib/live.ts';
const { startLiveUpdates } = (await import(/* @vite-ignore */ `../src/web/${file}`)) as { startLiveUpdates: (qc: QueryClient) => () => void };

type Listener = (ev: { data: string }) => void;
class Stream {
  static all: Stream[] = [];
  static get open() {
    return Stream.all.filter((s) => s.readyState !== 2);
  }
  readyState = 0;
  private readonly on = new Map<string, Listener[]>();
  constructor(readonly url: string) {
    Stream.all.push(this);
  }
  addEventListener(event: string, fn: Listener) {
    this.on.set(event, [...(this.on.get(event) ?? []), fn]);
  }
  say(event: string, data: unknown = {}) {
    for (const fn of this.on.get(event) ?? []) fn({ data: JSON.stringify(data) });
  }
  opens() {
    this.readyState = 1;
    this.say('open');
  }
  /** As a browser does with an answer that is not a stream: it gives up. */
  refused() {
    this.readyState = 2;
    this.say('error');
  }
  close() {
    this.readyState = 2;
  }
}

class Channel {
  static all = new Set<Channel>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    Channel.all.add(this);
  }
  postMessage(data: unknown) {
    if (!Channel.all.has(this)) throw new Error('closed');
    for (const c of Channel.all) if (c !== this && c.name === this.name) queueMicrotask(() => Channel.all.has(c) && c.onmessage?.({ data: structuredClone(data) }));
  }
  close() {
    Channel.all.delete(this);
  }
}

interface Held { end: (err?: Error) => void }
interface Asked { run: () => void }
/** Web Locks, of one name: one holder, a queue, `ifAvailable`, `steal` and `signal`. */
class Locks {
  held: Held | undefined;
  waiting: Asked[] = [];
  request(_name: string, options: { ifAvailable?: boolean; steal?: boolean; signal?: AbortSignal }, fn: (lock: object | null) => unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const run = () => {
        const mine: Held = {
          end: (err) => {
            if (this.held !== mine) return;
            this.held = undefined;
            if (err) reject(err);
            this.waiting.shift()?.run();
          },
        };
        this.held = mine;
        void Promise.resolve(fn({})).then((v) => {
          mine.end();
          resolve(v);
        });
      };
      if (options.steal) {
        const was = this.held;
        run();
        const mine = this.held;
        this.held = was;
        // The one it is taken from is told; those waiting still wait.
        const queue = this.waiting;
        this.waiting = [];
        was?.end(new Error('stolen'));
        this.waiting = queue;
        this.held = mine;
      } else if (!this.held) run();
      else if (options.ifAvailable) resolve(fn(null));
      else {
        const asked: Asked = { run };
        this.waiting.push(asked);
        options.signal?.addEventListener('abort', () => {
          this.waiting = this.waiting.filter((x) => x !== asked);
          reject(new Error('aborted'));
        });
      }
    });
  }
}

/** The page, for `document.hidden`. Each tab has its own in a browser: here `show` can tell one alone. */
class Page {
  hidden = false;
  private on: { fn: () => void; tab: number }[] = [];
  addEventListener(_event: string, fn: () => void) {
    this.on.push({ fn, tab: opened });
  }
  removeEventListener(_event: string, fn: () => void) {
    this.on = this.on.filter((x) => x.fn !== fn);
  }
  show(shown: boolean, tab?: number) {
    this.hidden = !shown;
    for (const x of this.on) if (tab === undefined || x.tab === tab) x.fn();
  }
}
/** Tabs opened so far: the first is 1. */
let opened = 0;

let page: Page;
let locks: Locks;
const closing: (() => void)[] = [];
/** A tab: its own queries, and what live updates made it ask for again. */
const tab = () => {
  opened++;
  const qc = new QueryClient();
  const asked: string[] = [];
  vi.spyOn(qc, 'invalidateQueries').mockImplementation((f) => {
    asked.push(f?.queryKey ? f.queryKey.join('/') : 'everything');
    return Promise.resolve();
  });
  const close = startLiveUpdates(qc);
  closing.push(close);
  return { asked, close };
};
/** Let messages, locks and the wait before a refresh go by. */
const settle = (ms = 200) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  opened = 0;
  Stream.all = [];
  Channel.all.clear();
  page = new Page();
  locks = new Locks();
  vi.stubGlobal('document', page);
  vi.stubGlobal('EventSource', Stream);
  vi.stubGlobal('BroadcastChannel', Channel);
  vi.stubGlobal('navigator', { locks });
});
afterEach(() => {
  for (const close of closing.splice(0)) close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('live updates in several tabs', () => {
  it('come over one stream, however many tabs are open', async () => {
    for (let i = 0; i < 7; i++) tab();
    await settle();
    expect(Stream.all.map((s) => s.url)).toEqual(['/api/events']);
  });

  it('reach every tab, which asks again for what changed', async () => {
    const tabs = [tab(), tab(), tab()];
    await settle();
    const [stream] = Stream.open;
    stream!.opens();
    await settle();
    // The first tab's page has only just loaded: there is nothing to ask for again.
    expect(tabs.map((t) => t.asked)).toEqual([[], [], []]);
    stream!.say('import', { id: 'imp_1' });
    stream!.say('session', { id: 'ses_1' });
    await settle();
    for (const t of tabs) expect(t.asked).toEqual(['imports', 'import', 'summary', 'sessions', 'session/ses_1']);
    // Several changes at once are asked for once.
    for (const t of tabs) t.asked.length = 0;
    stream!.say('data', { version: 2 });
    stream!.say('data', { version: 3 });
    await settle();
    for (const t of tabs) expect(t.asked).toEqual(['everything']);
  });

  it('pass to another tab when the one with the stream closes, and all ask again for what they may have missed', async () => {
    const [first, second, third] = [tab(), tab(), tab()];
    await settle();
    Stream.open[0]!.opens();
    first.close();
    await settle();
    expect(Stream.all).toHaveLength(2);
    expect(Stream.open).toHaveLength(1);
    expect(second.asked).toEqual([]);
    Stream.open[0]!.opens();
    await settle();
    expect([first.asked, second.asked, third.asked]).toEqual([[], ['everything'], ['everything']]);
    // A tab that was only waiting goes without a word; the last one closes the stream.
    third.close();
    await settle();
    expect(Stream.open).toHaveLength(1);
    second.close();
    await settle();
    expect([Stream.all.length, Stream.open.length]).toEqual([2, 0]);
  });

  it('are taken over by the tab in view when the one with the stream is frozen', async () => {
    const first = tab();
    const second = tab();
    await settle();
    // While it says it is there, nothing moves, however quiet the server is.
    await settle(600_000);
    expect(Stream.all).toHaveLength(1);
    // Frozen: nothing it says is heard any more.
    const [frozen] = Channel.all;
    frozen!.postMessage = () => undefined;
    await settle(200_000);
    expect(Stream.all).toHaveLength(2);
    expect(Stream.open).toEqual([Stream.all[1]]);
    // The first waits its turn again.
    second.close();
    await settle();
    expect(Stream.open).toEqual([Stream.all[2]]);
    first.close();
  });

  it('ask for the stream again when the server refused it, less and less often', async () => {
    const [first, second] = [tab(), tab()];
    await settle();
    Stream.open[0]!.opens();
    Stream.open[0]!.refused();
    await settle(4_000);
    expect(Stream.all).toHaveLength(1);
    await settle(2_000);
    expect(Stream.all).toHaveLength(2);
    Stream.open[0]!.refused();
    await settle(6_000);
    expect(Stream.all).toHaveLength(2);
    await settle(5_000);
    expect(Stream.all).toHaveLength(3);
    Stream.open[0]!.opens();
    await settle();
    expect([first.asked, second.asked]).toEqual([['everything'], ['everything']]);
  });
});

describe('a stream the server refuses while the tab that has it is hidden', () => {
  /** The first tab, hidden and refused until it asks only every five minutes; and `others` beside it. */
  const refusedForLong = async (others = 0) => {
    const tabs = Array.from({ length: 1 + others }, tab);
    await settle();
    Stream.open[0]!.opens();
    page.hidden = true;
    for (let i = 0; i < 9; i++) {
      Stream.open[0]!.refused();
      await settle(300_000);
    }
    Stream.open[0]!.refused();
    const asked = Stream.all.length;
    await settle(200_000);
    expect(Stream.all).toHaveLength(asked);
    expect(Stream.open).toEqual([]);
    return { tabs, asked };
  };

  it('is asked for at once when a tab opens in view, as after signing in again there', async () => {
    const { tabs, asked } = await refusedForLong();
    page.hidden = false;
    const second = tab();
    await settle(0);
    expect(Stream.all).toHaveLength(asked + 1);
    expect(Stream.open).toHaveLength(1);
    Stream.open[0]!.opens();
    await settle();
    expect([tabs[0]!.asked, second.asked]).toEqual([['everything'], ['everything']]);
    // And from then on, both hear what the server says, over the one stream.
    Stream.open[0]!.say('proposal');
    await settle();
    expect(second.asked).toEqual(['everything', 'proposals', 'proposal']);
    expect(Stream.open).toHaveLength(1);
  });

  it('is asked for at once when another tab, or its own, is shown', async () => {
    const { asked } = await refusedForLong(1);
    page.show(true, 2);
    await settle(0);
    expect(Stream.all).toHaveLength(asked + 1);
    // On its way, it is not asked for twice.
    page.show(true, 2);
    page.show(true, 1);
    await settle(0);
    expect(Stream.all).toHaveLength(asked + 1);
    page.hidden = true;
    Stream.open[0]!.refused();
    page.show(true, 1);
    expect(Stream.all).toHaveLength(asked + 2);
  });

  it('is asked for every half a minute or so while any tab is in view, and not while none is', async () => {
    const { asked } = await refusedForLong(1);
    page.show(true, 2);
    await settle(0);
    for (let i = 1; i <= 4; i++) {
      Stream.open[0]!.refused();
      await settle(31_000);
      expect(Stream.all).toHaveLength(asked + 1 + i);
    }
    // Hidden tabs hurry no one.
    page.hidden = true;
    Stream.open[0]!.refused();
    const before = Stream.all.length;
    tab();
    await settle(25_000);
    expect(Stream.all).toHaveLength(before);
  });

  it('does not keep a frozen tab in its place: asking it to hurry is not hearing from it', async () => {
    const tabs = [tab(), tab(), tab()];
    await settle();
    [...Channel.all][0]!.postMessage = () => undefined;
    await settle(200_000);
    expect(Stream.all.length).toBeGreaterThan(1);
    expect(Stream.open).toHaveLength(1);
    expect(Stream.open[0]).not.toBe(Stream.all[0]);
    for (const t of tabs) t.close();
  });
});

describe('live updates in a browser that cannot share a stream', () => {
  const without = {
    'no locks': () => vi.stubGlobal('navigator', {}),
    'no channel': () => vi.stubGlobal('BroadcastChannel', undefined),
    'locks it refuses to give': () => vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new Error('not allowed here')) } }),
  };
  it.each(Object.entries(without))('come over a stream of the tab’s own, closed while it is hidden: %s', async (_, take) => {
    take();
    const t = tab();
    await settle();
    expect(Stream.open).toHaveLength(1);
    Stream.open[0]!.opens();
    Stream.open[0]!.say('proposal', { id: 'prop_1' });
    await settle();
    expect(t.asked).toEqual(['proposals', 'proposal']);
    page.show(false);
    expect(Stream.open).toHaveLength(0);
    page.show(true);
    expect(Stream.open).toHaveLength(1);
    Stream.open[0]!.opens();
    await settle();
    expect(t.asked).toEqual(['proposals', 'proposal', 'everything']);
    t.close();
    page.show(false);
    page.show(true);
    expect(Stream.open).toHaveLength(0);
  });
});
