// Live feeds: readings of an account's value and holdings from a provider's own API, often while
// someone has the app open and less often otherwise (docs/ARCHITECTURE.md, "Live feeds"). What is
// particular to a provider is its driver's (driver.ts); this is what every feed does.
//
//   - Optional. With no key set a feed is off: nothing is scheduled and nothing is asked.
//   - Every reading is appended to the work area (feeds/<feed>/<yyyy-mm>.jsonl), with the checks it
//     passed or failed. It is not a Store write: the 'feed' server-sent event refreshes only what
//     shows it.
//   - A driver's readings are recorded only when it is `recording: 'auto'`, Trading 212's alone: about
//     one an hour in market hours, and the close, as valuations with their holdings (record.ts), a
//     Store write committed like any other change. Any other feed's stay in the work area.
//   - Its filled orders, when it can read them, become an import waiting for your review (t212-orders.ts).
//   - The latest good reading stands for the account's value today while it is fresh (live.ts).
//   - Cadence: every `watchedSeconds` while a page in the app is visible (the browser says so through
//     POST /api/feeds/<feed>/watch), every `backgroundMinutes` in market hours (weekdays
//     07:00–22:00 UK time, covering London and US trading), and every `quietMinutes` otherwise.
//     Failures back off; a refused key waits an hour; a rate limit waits for its reset.

import { EventEmitter } from 'node:events';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FeedOrdersSyncResponse, FeedReading, FeedStatus, FeedTodayResponse } from '../../shared/feeds';
import type { Account, Transaction } from '../../shared/schema';
import { nowISO } from '../fsutil';
import { inMarketHours } from './clock';
import { FeedError, recordingOf, type FeedDriver, type FeedReadContext, type FeedRecording } from './driver';
import { liveOverride, type LiveOverride } from './live';
import { lastRecorded, recordIfDue, type RecordingStore } from './record';
import { syncOrders, type FiledImport, type OrderDrafts } from './t212-orders';
import type { T212Config } from './trading212';
import { Trading212Driver, type T212Reader } from './trading212-driver';

export { inMarketHours } from './clock';

/** How long one "the app is open" from the browser counts for: it says so every 30s while visible. */
export const WATCH_HOLD_MS = 45_000;
/** A refresh asked for this soon after the last attempt is answered with the reading already held. */
export const MIN_REFRESH_GAP_MS = 5_000;
/** The longest wait after failures. */
const MAX_BACKOFF_MS = 60 * 60_000;

/** What the feed needs from the store: the accounts to link to, their rows, and where to record. */
export interface FeedStore extends RecordingStore {
  readonly accounts: Account[];
  transactions(accountId: string): Transaction[];
  /** The imports filed, to leave alone the orders you have already decided on. */
  readonly imports?: readonly FiledImport[];
}

interface RunnerOptions {
  now?: () => number;
  /** Take readings by itself (a serving instance). Off in tests and scripts. */
  autoRun?: boolean;
  /** Record an 'auto' feed's readings as valuations when due (default: when it takes readings by itself). */
  record?: boolean;
  /** Runs the recording as the feed (the audit log names it). */
  asActor?: <T>(fn: () => Promise<T>, feed: string) => Promise<T>;
  /** Spaces the pages of a list (tests pass one that does not wait). */
  wait?: (ms: number) => Promise<void>;
  /** Told when a feed starts working or stops (the audit log records it). */
  onStateChange?: (change: { ok: boolean; message: string; feed: string }) => void;
}

export interface LiveFeedOptions extends RunnerOptions {
  /** Trading 212's API client (tests pass one with a fake fetch). */
  client?: T212Reader;
  /** Any other feeds, beside Trading 212's. */
  drivers?: readonly FeedDriver[];
  /** Where orders wait for review: the imports. Without it, no orders are read. */
  imports?: OrderDrafts;
}

const DEFAULT_WAIT = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One feed at work: its driver's readings, when they are taken, and what is kept of them. */
class FeedRunner extends EventEmitter {
  private readonly now: () => number;
  private readonly autoRun: boolean;
  private readonly recording: boolean;
  readonly mode: FeedRecording;
  private readonly dir: string;
  private latest: FeedReading | undefined;
  /** The latest reading that passed its checks, and the latest held back since. */
  private good: FeedReading | undefined;
  private held: FeedReading | undefined;
  private todays: { date: string; points: { at: string; totalValue: number }[] } = { date: '', points: [] };
  private lastAttemptAt = 0;
  private lastError: string | undefined;
  private lastRecorded: { at: string; why: string } | undefined;
  private recordError: string | undefined;
  private failures = 0;
  private waitUntil = 0;
  private watchedUntil = 0;
  private linkProblem: string | undefined;
  private inFlight: Promise<void> | undefined;
  private ordersInFlight: Promise<FeedOrdersSyncResponse> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private nextAt = 0;
  private running = false;
  private everOk: boolean | undefined;

  constructor(
    private readonly store: FeedStore,
    workDir: string,
    readonly driver: FeedDriver,
    private readonly opts: RunnerOptions,
  ) {
    super();
    this.now = opts.now ?? Date.now;
    this.autoRun = Boolean(opts.autoRun);
    this.mode = recordingOf(driver);
    // Whatever is asked of it, a feed that is not 'auto' records nothing by itself.
    this.recording = this.mode === 'auto' && (opts.record ?? this.autoRun);
    this.dir = path.join(workDir, 'feeds', driver.id);
  }

  private context(): FeedReadContext {
    return { at: nowISO(new Date(this.now())), store: this.store, wait: this.opts.wait ?? DEFAULT_WAIT };
  }

  /** Load the latest readings, and what the driver keeps, from the work area; then start reading when on. */
  async init(): Promise<void> {
    const at = new Date(this.now());
    const month = nowISO(at).slice(0, 7);
    const readings = [...(await this.readMonth(prevMonth(month))), ...(await this.readMonth(month))];
    this.latest = readings[readings.length - 1];
    // A reading from before the checks existed counts as one that passed them.
    this.good = readings.findLast((r) => r.check?.ok !== false);
    this.held = this.latest && this.latest.check?.ok === false ? this.latest : undefined;
    const date = nowISO(at).slice(0, 10);
    this.todays = { date, points: readings.filter((r) => r.at.slice(0, 10) === date && r.check?.ok !== false).map((r) => ({ at: r.at, totalValue: r.totalValue })) };
    await this.driver.load?.();
    if (this.autoRun) {
      this.running = true;
      this.schedule();
    }
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private link(last4: string | undefined) {
    return this.driver.link(last4, this.store.accounts);
  }

  status(): FeedStatus {
    const { driver } = this;
    const linked = this.link(this.latest?.accountLast4);
    const { cashMovements, cashError, orders, environment } = driver.status?.() ?? {};
    const status: FeedStatus = { id: driver.id, name: driver.name, configured: true, running: this.running, accountId: linked.accountId, failures: this.failures, watched: this.watched(), intervals: { ...driver.cadence }, recording: this.mode };
    if (environment) status.environment = environment;
    if (linked.accountId) {
      const name = this.store.accounts.find((a) => a.id === linked.accountId)?.name;
      if (name) status.accountName = name;
    }
    const problem = linked.problem ?? this.linkProblem;
    if (problem && this.latest) status.linkProblem = problem;
    // The latest reading that counts; one held back is said separately.
    if (this.good) status.latest = { ...this.good, accountId: linked.accountId };
    if (this.held) status.heldBack = { at: this.held.at, reason: this.held.check?.reason ?? 'It failed the checks' };
    if (this.lastAttemptAt) status.lastAttemptAt = nowISO(new Date(this.lastAttemptAt));
    if (this.lastError) status.lastError = this.lastError;
    if (this.running && this.nextAt) status.nextAt = nowISO(new Date(this.nextAt));
    const recorded = this.mode === 'auto' && linked.accountId ? lastRecorded(this.store.balances(linked.accountId)) : undefined;
    if (recorded?.at) status.lastRecorded = this.lastRecorded?.at === recorded.at ? this.lastRecorded : { at: recorded.at };
    if (this.recordError) status.recordError = this.recordError;
    if (cashMovements) status.cashMovements = cashMovements;
    if (cashError) status.cashError = cashError;
    if (orders) status.orders = orders;
    return status;
  }

  /** Today's readings that passed their checks, oldest first. */
  today(): FeedTodayResponse {
    const date = nowISO(new Date(this.now())).slice(0, 10);
    return { id: this.driver.id, date, points: this.todays.date === date ? [...this.todays.points] : [] };
  }

  /** The latest good reading as today's value of its account, when it may stand for it (live.ts). */
  liveOverride(): LiveOverride | undefined {
    if (!this.good) return undefined;
    const accountId = this.link(this.good.accountLast4).accountId;
    if (!accountId) return undefined;
    const reading = { ...this.good, accountId };
    return liveOverride(reading, this.store.accounts.find((a) => a.id === accountId), this.store.balances(accountId), new Date(this.now()), this.driver.name);
  }

  /** Someone has the app open: read often from now, and at once if the latest reading is older than that. */
  watch(): void {
    this.watchedUntil = this.now() + WATCH_HOLD_MS;
    const age = this.latest ? this.now() - Date.parse(this.latest.at) : Infinity;
    if (age >= this.driver.cadence.watchedSeconds * 1000 && this.now() >= this.dueAt()) void this.refresh();
    else this.schedule();
  }

  /**
   * Take a reading now, unless one is under way (it is waited for), one was tried in the last few
   * seconds, or a rate limit or failure says to wait.
   */
  async refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    if (now - this.lastAttemptAt < MIN_REFRESH_GAP_MS || now < this.waitUntil) {
      this.schedule();
      return;
    }
    this.inFlight = this.read().finally(() => {
      this.inFlight = undefined;
      this.schedule();
    });
    return this.inFlight;
  }

  /**
   * Put the account's filled orders not recorded yet in one import that waits for review. One at a
   * time: a second asked for meanwhile is answered with the first's.
   */
  syncOrders(imports: OrderDrafts, opts: { since?: string | undefined } = {}): Promise<FeedOrdersSyncResponse> {
    this.ordersInFlight ??= this.readOrders(imports, opts.since).finally(() => {
      this.ordersInFlight = undefined;
    });
    return this.ordersInFlight;
  }

  private async readOrders(imports: OrderDrafts, since: string | undefined): Promise<FeedOrdersSyncResponse> {
    const driver = this.driver;
    if (!driver.readOrders) throw new FeedError(`The ${driver.name} feed has no orders to read.`, 404);
    // Which account they are for comes from a reading: one is taken first when there has been none.
    if (!this.latest) await this.refresh();
    const linked = this.link(this.latest?.accountLast4);
    if (!linked.accountId) throw new FeedError(linked.problem ?? this.lastError ?? `The ${driver.name} feed is not linked to an account here.`, 409);
    const read = await driver.readOrders({ ...this.context(), ...(since ? { since } : {}) });
    const result = await syncOrders({ read, accountId: linked.accountId, rows: this.store.transactions(linked.accountId), imports, filed: this.store.imports ?? [], today: nowISO(new Date(this.now())).slice(0, 10) });
    this.emit('status');
    return result;
  }

  private watched(): boolean {
    return this.now() < this.watchedUntil;
  }

  /** How long until the next reading is due, by what is happening now. */
  private intervalMs(): number {
    const cadence = this.driver.cadence;
    if (this.watched()) return cadence.watchedSeconds * 1000;
    return inMarketHours(new Date(this.now())) ? cadence.backgroundMinutes * 60_000 : cadence.quietMinutes * 60_000;
  }

  private dueAt(): number {
    if (!this.lastAttemptAt) return Math.max(this.waitUntil, 0);
    return Math.max(this.lastAttemptAt + this.intervalMs(), this.waitUntil);
  }

  private schedule(): void {
    if (!this.running) return;
    clearTimeout(this.timer);
    const now = this.now();
    this.nextAt = Math.max(this.dueAt(), now);
    // Wake at least each minute, so a change of cadence (the app opened, market hours) is noticed.
    const wait = Math.min(this.nextAt - now, 60_000);
    this.timer = setTimeout(() => {
      if (this.now() >= this.dueAt()) void this.refresh();
      else this.schedule();
    }, wait);
    this.timer.unref?.();
  }

  private async read(): Promise<void> {
    this.lastAttemptAt = this.now();
    const ctx = this.context();
    let reading: FeedReading;
    try {
      reading = await this.driver.read(ctx);
    } catch (err) {
      this.failed(err);
      return;
    }
    this.failures = 0;
    this.lastError = undefined;
    this.waitUntil = 0;
    this.linkProblem = this.link(reading.accountLast4).problem;
    reading.check = await this.driver.check(reading, { good: this.good, held: this.held }, ctx);
    await this.append(reading);
    this.latest = reading;
    if (reading.check.ok) {
      this.good = reading;
      this.held = undefined;
      const date = reading.at.slice(0, 10);
      if (this.todays.date !== date) this.todays = { date, points: [] };
      this.todays.points.push({ at: reading.at, totalValue: reading.totalValue });
    } else {
      this.held = reading;
    }
    if (this.everOk !== true) this.opts.onStateChange?.({ ok: true, feed: this.driver.id, message: `${this.driver.name} feed is reading the account${reading.accountId ? ` (${reading.accountId})` : ', not linked to an account yet'}` });
    this.everOk = true;
    if (reading.check.ok && this.recording) await this.record(reading);
    this.emit('reading', reading);
  }

  private async record(reading: FeedReading): Promise<void> {
    const run = this.opts.asActor ?? (<T>(fn: () => Promise<T>) => fn());
    try {
      const result = await run(() => recordIfDue(this.store, reading, this.driver.name), this.driver.id);
      if (result.recorded) this.lastRecorded = { at: reading.at, why: result.why };
      this.recordError = undefined;
    } catch (err) {
      this.recordError = (err as Error).message;
    }
  }

  private failed(err: unknown): void {
    const e = err instanceof FeedError ? err : new FeedError((err as Error).message || 'The reading failed.');
    if (e.status === 429 && e.retryAt) {
      // A rate limit is not a failure: wait for its reset.
      this.waitUntil = e.retryAt;
    } else {
      this.failures++;
      this.lastError = e.message;
      const backoff = e.keyRefused ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, Math.max(this.intervalMs(), 15_000) * 2 ** Math.min(this.failures - 1, 10));
      this.waitUntil = this.now() + backoff;
      if (this.everOk !== false) this.opts.onStateChange?.({ ok: false, feed: this.driver.id, message: `${this.driver.name} feed failed: ${e.message}` });
      this.everOk = false;
    }
    this.emit('status');
  }

  private async append(reading: FeedReading): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(path.join(this.dir, `${reading.at.slice(0, 7)}.jsonl`), `${JSON.stringify(reading)}\n`, { mode: 0o600 });
  }

  private async readMonth(month: string): Promise<FeedReading[]> {
    let text: string;
    try {
      text = await readFile(path.join(this.dir, `${month}.jsonl`), 'utf8');
    } catch {
      return [];
    }
    const out: FeedReading[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as FeedReading;
        if (r && typeof r.at === 'string' && typeof r.totalValue === 'number') out.push(r);
      } catch {
        // A line cut short by a crash: skip it.
      }
    }
    return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
}

/** Trading 212's, as the feeds list has it with no key set. */
const TRADING_212 = { id: 'trading-212', name: 'Trading 212', cadence: { watchedSeconds: 15, backgroundMinutes: 15, quietMinutes: 180 } };

/**
 * Every feed there is. With one feed in all but tests, the calls that take a feed's id mean Trading
 * 212's when none is given.
 */
export class LiveFeedService extends EventEmitter {
  private readonly runners = new Map<string, FeedRunner>();

  constructor(
    store: FeedStore,
    workDir: string,
    cfg: T212Config | undefined,
    private readonly opts: LiveFeedOptions = {},
  ) {
    super();
    // One listener per open page's event stream.
    this.setMaxListeners(0);
    const now = opts.now ?? Date.now;
    const drivers: FeedDriver[] = [...(cfg ? [new Trading212Driver(cfg, path.join(workDir, 'feeds', TRADING_212.id), { now, ...(opts.client ? { client: opts.client } : {}) })] : []), ...(opts.drivers ?? [])];
    for (const driver of drivers) {
      if (this.runners.has(driver.id) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(driver.id)) throw new Error(`"${driver.id}" is not a name for another feed.`);
      const runner = new FeedRunner(store, workDir, driver, opts);
      runner.on('reading', (r: FeedReading) => this.emit('reading', r));
      runner.on('status', () => this.emit('status', { feed: driver.id }));
      this.runners.set(driver.id, runner);
    }
  }

  /** Whether a feed is one this app knows, set up or not. */
  knows(id: string): boolean {
    return id === TRADING_212.id || this.runners.has(id);
  }

  /** Trading 212's feed is set up. */
  get configured(): boolean {
    return this.isConfigured(TRADING_212.id);
  }

  isConfigured(id: string): boolean {
    return this.runners.has(id);
  }

  /** Load what each feed keeps in the work area, then start reading when on. */
  async init(): Promise<void> {
    for (const r of this.runners.values()) await r.init();
  }

  stop(): void {
    for (const r of this.runners.values()) r.stop();
  }

  status(id: string = TRADING_212.id): FeedStatus {
    return this.runners.get(id)?.status() ?? { id, name: TRADING_212.name, configured: false, running: false, accountId: null, failures: 0, watched: false, intervals: { ...TRADING_212.cadence } };
  }

  /** Every feed's state: Trading 212's first, set up or not. */
  statuses(): FeedStatus[] {
    return [this.status(), ...[...this.runners.keys()].filter((id) => id !== TRADING_212.id).map((id) => this.status(id))];
  }

  /** Today's readings that passed their checks, oldest first. */
  today(id: string = TRADING_212.id): FeedTodayResponse {
    return this.runners.get(id)?.today() ?? { id, date: nowISO(new Date((this.opts.now ?? Date.now)())).slice(0, 10), points: [] };
  }

  /** One feed's latest good reading as today's value of its account, when it may stand for it (live.ts). */
  liveOverride(id: string = TRADING_212.id): LiveOverride | undefined {
    return this.runners.get(id)?.liveOverride();
  }

  /** Every account whose value today is a live reading's: one each, the newest when two feeds read one account. */
  liveOverrides(): LiveOverride[] {
    const byAccount = new Map<string, LiveOverride>();
    for (const r of this.runners.values()) {
      const live = r.liveOverride();
      const had = live && byAccount.get(live.accountId);
      if (live && (!had || Date.parse(live.at) > Date.parse(had.at))) byAccount.set(live.accountId, live);
    }
    return [...byAccount.values()];
  }

  /** Someone has the app open: read often from now. */
  watch(id: string = TRADING_212.id): void {
    this.runners.get(id)?.watch();
  }

  /** Take a reading now, unless it is too soon. */
  async refresh(id: string = TRADING_212.id): Promise<void> {
    await this.runners.get(id)?.refresh();
  }

  /** Put a feed's filled orders in an import that waits for review (t212-orders.ts): never written to data/ by itself. */
  async syncOrders(id: string = TRADING_212.id, opts: { since?: string | undefined } = {}): Promise<FeedOrdersSyncResponse> {
    const runner = this.runners.get(id);
    if (!runner) throw new FeedError('This feed is not set up here.', 404);
    if (!this.opts.imports) throw new FeedError('There is nowhere to put the orders for review here.', 503);
    return runner.syncOrders(this.opts.imports, opts);
  }
}

/** The month before a "YYYY-MM". */
function prevMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
