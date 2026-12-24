// What a live feed is (docs/ARCHITECTURE.md, "Live feeds"): a driver for one provider's API. It only
// reads. `LiveFeedService` (service.ts) does what is the same for every one: when to read, keeping the
// readings in the work area, backing off, and what stands for today.
//
// A driver says what becomes of what it reads (`recording`):
// - 'draft', the default: nothing of it is written to data/. What it has to record (filled orders) is
//   put in an import that waits for the owner's review, through the same pipeline as an upload.
// - 'auto': about one reading an hour is recorded without a review. It is the owner's exception for
//   Trading 212 alone (docs/DECISIONS.md, 2026-11-09), so it is refused for any feed not listed in
//   `FEED_IDS`, whatever the driver says.

import { isRecordedFeed, type FeedId, type FeedReading, type FeedStatus } from '../../shared/feeds';
import type { Account, Transaction } from '../../shared/schema';

export type FeedRecording = 'draft' | 'auto';

/** How often to read: while a page is open, in market hours, and at other times. */
export interface FeedCadence {
  watchedSeconds: number;
  backgroundMinutes: number;
  quietMinutes: number;
}

/** What a driver may look at of the store: the accounts to link to and their rows. It never writes. */
export interface FeedAccounts {
  readonly accounts: Account[];
  transactions(accountId: string): Transaction[];
}

export interface FeedReadContext {
  /** When the reading is taken: ISO 8601 with offset. */
  at: string;
  store: FeedAccounts;
  /** Spaces the pages of a list (tests pass one that does not wait). */
  wait(ms: number): Promise<void>;
}

/** The last reading that could be believed, and the last held back since. */
export interface FeedEarlier {
  good: FeedReading | undefined;
  held: FeedReading | undefined;
}

export interface FeedCheck {
  ok: boolean;
  reason?: string;
}

/** The app's account a feed's readings belong to, or why there is none. */
export interface FeedLink {
  accountId: string | null;
  problem?: string;
}

/** One filled order, as the provider gives it, in the parts every provider has. */
export interface FeedOrder {
  /** The provider's number for it: what tells it apart (`sourceId`). */
  id: string;
  /** When it was filled: ISO 8601. */
  filledAt: string;
  side: 'buy' | 'sell';
  ticker: string;
  isin?: string;
  name?: string;
  units: number;
  /** Per unit, in `priceCurrency`. */
  price: number;
  priceCurrency?: string;
  /** The cash that moved, in `currency`: always positive, `side` says which way. */
  cash: number;
  currency: string;
  /** As the provider prints it: which way round it is, is worked out from the money (`tradeOf`). */
  fxRate?: number;
  /** The order was called off with this many units asked for, and only these filled. */
  partFilledOf?: number;
  /** Fees and taxes by the provider's own names. */
  charges: { name: string; amount: number; currency?: string }[];
  /** The order as the provider gave it, whole. */
  raw: unknown;
}

/** An order that is not one to import: why, and what it was. */
export interface FeedOrderLeftOut {
  id: string;
  why: 'not-filled' | 'part-filled' | 'not-a-trade';
  /** For one called off after part of it was filled: that part, which did move units and money. */
  order?: FeedOrder;
}

export interface FeedOrdersRead {
  filled: FeedOrder[];
  leftOut: FeedOrderLeftOut[];
  /** More history is still to be read: the next call goes on from there. */
  more: boolean;
}

export interface FeedDriver {
  readonly id: FeedId;
  readonly name: string;
  readonly cadence: FeedCadence;
  /** Left out, 'draft': nothing it reads is recorded without the owner's review. */
  readonly recording?: FeedRecording;
  /** Its own part of the feed's status: the service it reads, its cash movements. */
  status?(): Partial<Pick<FeedStatus, 'environment' | 'cashMovements' | 'cashError' | 'orders'>>;
  /** Read what it keeps in the work area, in the feed's own directory. */
  load?(): Promise<void>;
  /** One reading of the account, linked to the app's account. */
  read(ctx: FeedReadContext): Promise<FeedReading>;
  /** Whether a reading can be believed (docs/FORMULAS.md §9, "Live readings"). It may read more to tell, and put it on the reading. */
  check(reading: FeedReading, earlier: FeedEarlier, ctx: FeedReadContext): FeedCheck | Promise<FeedCheck>;
  /** The app's account for a reading, by the last 4 digits the provider gave. */
  link(last4: string | undefined, accounts: readonly Account[]): FeedLink;
  /** Its filled orders since a day (all of them with none), oldest first. */
  readOrders?(ctx: FeedReadContext & { since?: string }): Promise<FeedOrdersRead>;
}

/** A request a provider refused or could not answer, in words fit for Settings (never the key). */
export class FeedError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** When asking again is allowed (ms since the epoch), when the provider said. */
    readonly retryAt?: number,
  ) {
    super(message);
  }
  /** The key itself was refused: asking again soon will not help. */
  get keyRefused(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

/**
 * What becomes of a driver's readings: 'draft' unless it says 'auto', and 'auto' only where the owner
 * approved it.
 */
export function recordingOf(driver: Pick<FeedDriver, 'id' | 'recording'>): FeedRecording {
  const recording = driver.recording ?? 'draft';
  if (recording === 'auto' && !isRecordedFeed(driver.id)) throw new Error(`The feed "${driver.id}" may not record its readings by itself: only a feed the owner approved for it does (FEED_IDS). Leave its recording as 'draft'.`);
  return recording;
}
