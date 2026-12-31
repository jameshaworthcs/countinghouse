// Live updates: the server says over server-sent events (`/api/events`) what changed, and the queries that show it
// are asked again. A stream holds a connection open, and over HTTP/1.1 a browser allows six to one host in all its
// tabs, so with one each the sixth tab could load nothing. The tabs share one instead: whichever holds a lock of the
// browser's (Web Locks) has the stream and passes on what it hears (BroadcastChannel). The lock is let go when that
// tab closes or crashes, and the next tab waiting takes over.

import type { QueryClient } from '@tanstack/react-query';

const EVENTS = ['data', 'job', 'import', 'session', 'ask', 'feed', 'proposal'] as const;
type LiveEvent = (typeof EVENTS)[number];
/** `missed`: the stream was away for a while, so anything may have changed. */
type Told = { event: LiveEvent; data?: string } | { event: 'missed' };

const NAME = 'finance-live-updates';
/** A stream the server refused is asked for again after this long, then twice as long each time, up to a limit. */
const RETRY_MS = 5_000;
/** The limit: with a tab in view the pages are wanted, so it is short; with none, there is no hurry. */
const RETRY_AT_MOST_MS = { inView: 30_000, hidden: 300_000 } as const;
/** The tab with the stream says it is there this often (a browser slows a hidden tab's timers to once a minute). */
const ALIVE_MS = 20_000;
/** A tab in view that hears nothing for this many turns of its own timer takes the stream over: a phone's browser stops hidden tabs dead. */
const CHECK_MS = 30_000;
const SILENT_CHECKS = 5;

interface Stream {
  close: () => void;
  /** Asks for a refused stream now, and does not wait its turn. One that is open or on its way is left alone. */
  hurry: () => void;
}

/** The stream itself. `behind`: something may have been missed before it. */
function openStream(tell: (m: Told) => void, behind: boolean): Stream {
  let es: EventSource;
  /** Set only while it waits to ask again. */
  let retry: ReturnType<typeof setTimeout> | undefined;
  let wait = RETRY_MS;
  const open = () => {
    es = new EventSource('/api/events');
    es.addEventListener('open', () => {
      wait = RETRY_MS;
      if (behind) tell({ event: 'missed' });
      // Opened again (the server restarted, the connection dropped), it has missed what came between.
      behind = true;
    });
    for (const event of EVENTS) es.addEventListener(event, (ev) => tell({ event, data: (ev as MessageEvent<string>).data }));
    es.addEventListener('error', () => {
      behind = true;
      // A dropped stream the browser opens again by itself; one refused (closed: 2) it gives up on.
      if (es.readyState !== 2) return;
      es.close();
      clearTimeout(retry);
      const most = document.hidden ? RETRY_AT_MOST_MS.hidden : RETRY_AT_MOST_MS.inView;
      retry = setTimeout(again, Math.min(wait, most));
      wait = Math.min(wait * 2, most);
    });
  };
  const again = () => {
    clearTimeout(retry);
    retry = undefined;
    open();
  };
  open();
  return {
    close: () => {
      clearTimeout(retry);
      retry = undefined;
      es.close();
    },
    hurry: () => {
      if (retry !== undefined) again();
    },
  };
}

/** A stream of this tab's own, open only while the tab is in view: for a browser that cannot share one (or a page not on https or localhost, which has no locks). */
function ownStream(tell: (m: Told) => void): () => void {
  let stream: Stream | undefined;
  let hidden = false;
  const turn = () => {
    if (document.hidden) {
      stream?.close();
      stream = undefined;
      hidden = true;
    } else stream ??= openStream(tell, hidden);
  };
  turn();
  document.addEventListener('visibilitychange', turn);
  return () => {
    document.removeEventListener('visibilitychange', turn);
    stream?.close();
  };
}

/** One stream for every tab open here. */
function sharedStream(locks: LockManager, hear: (m: Told) => void): () => void {
  const channel = new BroadcastChannel(NAME);
  const gone = new AbortController();
  let silent = 0;
  /** Closes the stream and lets the lock go, while this tab has them. */
  let drop: (() => void) | undefined;
  let stream: Stream | undefined;
  let own: (() => void) | undefined;

  channel.onmessage = (ev: MessageEvent<Told | { event: 'alive' } | { event: 'hurry' }>) => {
    // From a tab without the stream, so it says nothing of the one that has it.
    if (ev.data.event === 'hurry') return stream?.hurry();
    silent = 0;
    if (ev.data.event !== 'alive') hear(ev.data);
  };
  // The server may have refused the stream for a reason that is gone (signed out, and in again here), while the tab
  // that has it, hidden, waits minutes to ask again. So a tab in view asks it to hurry: as it opens, as it is shown,
  // and now and then after.
  const hurry = () => {
    if (document.hidden) return;
    if (stream) stream.hurry();
    else channel.postMessage({ event: 'hurry' });
  };
  const lead = (behind: boolean) =>
    new Promise<void>((done) => {
      if (gone.signal.aborted) return done();
      const alive = () => channel.postMessage({ event: 'alive' });
      alive();
      const beat = setInterval(alive, ALIVE_MS);
      const opened = openStream((m) => {
        channel.postMessage(m);
        hear(m);
      }, behind);
      stream = opened;
      drop = () => {
        drop = undefined;
        stream = undefined;
        clearInterval(beat);
        opened.close();
        done();
      };
    });
  /** Wait for the lock, for as long as the tab is open. */
  const queue = async () => {
    let held = false;
    const hold = (behind: boolean) => {
      held = true;
      return lead(behind);
    };
    // Free at once, this is the first tab, and its page has only now loaded. Later, there was a stream before this one.
    let options: LockOptions = { ifAvailable: true };
    while (!gone.signal.aborted) {
      held = false;
      const first = options.ifAvailable === true;
      try {
        await locks.request(NAME, options, (lock) => (lock ? hold(!first) : undefined));
      } catch {
        if (gone.signal.aborted) return;
        // Taken over by another tab: wait for it again. Refused before it was ever held, there are no locks to be had here.
        if (held) drop?.();
        else {
          own = ownStream(hear);
          return;
        }
      }
      options = { signal: gone.signal };
    }
  };
  void queue();
  hurry();
  document.addEventListener('visibilitychange', hurry);
  const check = setInterval(() => {
    hurry();
    if (drop || own || document.hidden || ++silent < SILENT_CHECKS) return;
    silent = 0;
    locks.request(NAME, { steal: true }, () => lead(true)).catch(() => drop?.());
  }, CHECK_MS);

  return () => {
    gone.abort();
    document.removeEventListener('visibilitychange', hurry);
    clearInterval(check);
    drop?.();
    own?.();
    channel.close();
  };
}

/** Ask again for what each event changes, until the function returned is called. */
export function startLiveUpdates(qc: QueryClient): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = (...keys: string[]) => {
    for (const key of keys) void qc.invalidateQueries({ queryKey: [key] });
  };
  const hear = (m: Told) => {
    // The one it is about, or all of them when it does not say.
    const id = () => {
      try {
        return (JSON.parse((m as { data: string }).data) as { id?: string }).id;
      } catch {
        return undefined;
      }
    };
    switch (m.event) {
      case 'data':
      case 'missed':
        clearTimeout(timer);
        timer = setTimeout(() => void qc.invalidateQueries(), 150);
        break;
      case 'job':
        refresh('jobs');
        // History's naming button follows its run, which may end after the names it wrote arrived.
        void qc.invalidateQueries({ queryKey: ['imports', 'history'] });
        break;
      case 'import':
        refresh('imports', 'import', 'summary');
        break;
      // A Claude session started, wrote to its transcript, or ended.
      case 'session': {
        const session = id();
        refresh('sessions');
        void qc.invalidateQueries({ queryKey: session ? ['session', session] : ['session'] });
        break;
      }
      // A question was asked, took a step, or was answered (Ask).
      case 'ask': {
        const asked = id();
        void qc.invalidateQueries({ queryKey: asked ? ['ask', asked] : ['ask'], exact: Boolean(asked) });
        void qc.invalidateQueries({ queryKey: ['ask'], exact: true });
        break;
      }
      // The optional live feed took a reading, or failed to: what shows it, and today's figures
      // that count it (the Overview, Accounts, an account's page, Investments), refresh.
      case 'feed':
        refresh('feeds', 'summary', 'accounts', 'account', 'investments');
        break;
      // An agent proposed a fix, or took one back.
      case 'proposal':
        refresh('proposals', 'proposal');
        break;
    }
  };
  // Only a page on https or localhost has locks, whatever the types say.
  const locks = (navigator as { locks?: LockManager }).locks;
  const stop = locks && typeof BroadcastChannel !== 'undefined' ? sharedStream(locks, hear) : ownStream(hear);
  return () => {
    clearTimeout(timer);
    stop();
  };
}
