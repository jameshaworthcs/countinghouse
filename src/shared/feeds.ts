// Live feeds: an optional connection to a provider's own API that reads an account's value and
// holdings far more often than statements do (docs/ARCHITECTURE.md, "Live feeds"). Each is a driver
// (src/server/feeds/driver.ts); Trading 212 is the only one. Readings are kept in the work area,
// never in data/, so the app runs the same with no feed set up.

/**
 * The feeds whose readings may be recorded in data/ without a review: the owner's stated exception
 * (docs/DECISIONS.md, 2026-11-09). A recorded reading names its feed (`source.feed`), and the format
 * takes no other: a new driver records nothing by itself until the owner says so and it is added here.
 */
export const FEED_IDS = ['trading-212'] as const;
export type RecordedFeedId = (typeof FEED_IDS)[number];
export type FeedId = RecordedFeedId | (string & {});

export const isRecordedFeed = (id: string): id is RecordedFeedId => (FEED_IDS as readonly string[]).includes(id);

/**
 * On a row read from a provider's API as an order (`attributes`): the provider's number for the order. Its
 * exports print another number for the same trade, so a row with this and one without never differ by
 * their ids alone (src/server/ingest/dedup.ts).
 */
export const API_ORDER_ATTRIBUTE = 'trading212.orderId';
export const isApiOrder = (attributes: Record<string, unknown> | null | undefined, sourceId?: string | null): boolean => {
  const id = attributes?.[API_ORDER_ATTRIBUTE];
  if (typeof id !== 'string' && typeof id !== 'number') return false;
  if (id === '') return false;
  if (sourceId === undefined) return true;
  return typeof sourceId === 'string' && sourceId === String(id);
};
/** The order a fill is of: one filled in parts has "<order>-<fill>" for each. */
export const orderNumberOf = (id: string): string => id.split('-')[0]!;
/** On an order: the numbers its export has for other orders like it, so no check takes one of those for it. */
export const OTHER_ORDERS_ATTRIBUTE = 'trading212.otherOrders';
export const otherOrdersOf = (attributes: Record<string, unknown> | null | undefined): string[] => {
  const v = attributes?.[OTHER_ORDERS_ATTRIBUTE];
  return typeof v === 'string' ? v.split(' ').filter(Boolean) : [];
};
/** On a row of an order called off after part of it was filled: how many units it was for. Its units moved, but it is left for you to tick. */
export const PART_FILLED_ATTRIBUTE = 'trading212.partFilledOf';
export const isPartFilled = (attributes: Record<string, unknown> | null | undefined): boolean => attributes?.[PART_FILLED_ATTRIBUTE] !== undefined;

/**
 * Trading 212's own code for an instrument, as the ticker an exchange knows it by: "AAPL_US_EQ" is AAPL in
 * the US, "VUSAl_EQ" VUSA in London (the small letter is the exchange). Anything else is given back as it is.
 */
export function exchangeTicker(code: string): { ticker: string; market?: 'US' | 'LSE' | 'other' } {
  const us = /^([A-Z0-9.]+)_US_EQ$/.exec(code);
  if (us) return { ticker: us[1]!, market: 'US' };
  const other = /^([A-Z0-9.]+)([a-z])?_EQ$/.exec(code);
  if (other) return { ticker: other[1]!, ...(other[2] ? { market: other[2] === 'l' ? ('LSE' as const) : ('other' as const) } : {}) };
  return { ticker: code };
}

/** One holding as a reading gives it. Money in the account's currency; `price` in the instrument's. */
export interface FeedHolding {
  ticker: string;
  isin?: string;
  name?: string;
  units: number;
  price: number;
  priceCurrency?: string;
  value: number;
  cost: number;
  gain: number;
  /** What currency moves added to or took from its value (account currency), when it is priced in another. */
  fxImpact?: number;
}

/** What the provider said the account held at one moment. */
export interface FeedReading {
  feed: FeedId;
  /** When it was read: ISO 8601 with offset. */
  at: string;
  /** The app's account it was linked to when read (null: not linked). */
  accountId: string | null;
  /** The last 4 digits of the provider's account number; never the whole number. */
  accountLast4?: string;
  currency: string;
  /** The account's whole value: investments and cash. */
  totalValue: number;
  cash: { free: number; inPies: number; reserved: number };
  investments: { value: number; cost: number; unrealisedGain: number; realisedGain: number };
  holdings: FeedHolding[];
  /**
   * Money paid in to date, net of withdrawals, from the provider's list of cash movements (its
   * deposits, withdrawals and transfers; a deposit your imports file as income, such as a
   * promotion, left out). Absent until that list has been read in full.
   */
  contributions?: number;
  /** The checks a reading passes before it counts (docs/FORMULAS.md §9, "Live readings"). */
  check?: { ok: boolean; reason?: string };
}

/** A feed's state, for Settings and the pages that show its latest reading (GET /api/feeds). */
export interface FeedStatus {
  id: FeedId;
  name: string;
  /** Its key is set (in .env). A feed is optional: unset, nothing about it runs. */
  configured: boolean;
  /** The provider's real-money service, or its practice-money one. */
  environment?: 'live' | 'demo';
  /** Taking readings by itself (a serving instance with the key set). */
  running: boolean;
  accountId: string | null;
  accountName?: string;
  /** Why readings are not linked to an account, when they are not. */
  linkProblem?: string;
  latest?: FeedReading;
  lastAttemptAt?: string;
  lastError?: string;
  /** Failures in a row. */
  failures: number;
  /** Someone has the app open: readings come every `watchedSeconds`. */
  watched: boolean;
  nextAt?: string;
  intervals: { watchedSeconds: number; backgroundMinutes: number; quietMinutes: number };
  /** The latest reading held back by the checks, and why. */
  heldBack?: { at: string; reason: string };
  /** The latest reading recorded as a valuation, and why it was due (when recorded since the app started). */
  lastRecorded?: { at: string; why?: string };
  /** Why the latest attempt to record a reading failed. */
  recordError?: string;
  /** The provider's cash movements as last read: how many, and when. */
  cashMovements?: { count: number; readAt: string; complete: boolean };
  /** Why the latest attempt to read the cash movements failed (the readings go on without it). */
  cashError?: string;
  /**
   * What becomes of what it reads: `auto`, about one reading an hour is recorded (Trading 212's, as the
   * owner approved); `draft`, nothing is recorded but what you commit from a review.
   */
  recording?: 'draft' | 'auto';
  /** It can read the account's filled orders (POST /api/feeds/:id/orders/sync), and how far it has. */
  orders?: { count: number; readAt?: string; complete: boolean };
}

export interface FeedsResponse {
  feeds: FeedStatus[];
}

/**
 * POST /api/feeds/:id/orders/sync: filled orders put in one import that waits for your review. Nothing
 * is written to data/ until you commit it.
 */
export interface FeedOrdersSyncResponse {
  /** Filled orders in the import made now. */
  created: number;
  /** Orders read and left out: recorded already, waiting in another import, left out by you before, or never filled. */
  skipped: number;
  /** The import to review, when one was made: also for orders part filled alone (`partFilled`). */
  importId?: string;
  /** Why each was left out. `leftOutByYou`: in an import of orders you filed without recording it. */
  left: { recorded: number; waiting: number; leftOutByYou: number; notFilled: number; notTrades: number };
  /**
   * Orders called off after part of them was filled, that nothing records yet: their units did move. They are
   * in the import too, unticked and marked, for you to tick.
   */
  partFilled: { orderId: string; date: string; ticker: string; side: 'buy' | 'sell'; units: number }[];
  /** There is more history still to read: ask again and it goes on from there. */
  more: boolean;
}

/** One thing the market-data refresh would ask for, or did: a public code and nothing else. */
export interface MarketDataAsk {
  source: 'fx' | 'prices';
  /** The currency code, ISIN or ticker sent. */
  code: string;
  provider: string;
  from: string;
  to: string;
  instrumentId?: string;
}

/** GET /api/feeds/market-data: public daily exchange rates and fund prices. Off unless you turn it on. */
export interface MarketDataStatus {
  enabled: boolean;
  fx: { enabled: boolean; provider: string; series: { currency: string; latest: string | null }[] };
  prices: {
    enabled: boolean;
    provider: string;
    series: { instrumentId: string; name: string; code: string; latest: string | null }[];
    /** Funds with no ISIN or ticker to ask by: nothing is asked about them. */
    withoutCode: { instrumentId: string; name: string }[];
  };
  lastRun?: { at: string; written: number; problems: number };
}

/** POST /api/feeds/market-data/refresh. */
export interface MarketDataRefreshResponse {
  dryRun: boolean;
  /** What it asked for; on a dry run, what it would. */
  asked: MarketDataAsk[];
  /** Research records written: a month of one series each. */
  written: { id: string; source: 'fx' | 'prices'; code: string; month: string; points: number }[];
  /** Points already recorded. */
  known: number;
  /** Points or series not believed, and why: none of them is written. */
  rejected: { source: 'fx' | 'prices'; code: string; date?: string; reason: string }[];
  /** Series that could not be read. */
  failed: { source: 'fx' | 'prices'; code: string; reason: string }[];
}

/** GET /api/feeds/:id/today: today's readings, oldest first (value and time only). */
export interface FeedTodayResponse {
  id: FeedId;
  date: string;
  points: { at: string; totalValue: number }[];
}
