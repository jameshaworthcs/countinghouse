// Trading 212 as a live feed (driver.ts): one Invest or Stocks ISA account read through its public API
// (trading212.ts). Its readings are the owner's one exception to "imports are drafts": about one an hour
// is recorded by itself (record.ts; docs/DECISIONS.md, 2026-11-09). Its orders are not: they wait for
// review like any import (t212-orders.ts).

import type { FeedReading, FeedStatus } from '../../shared/feeds';
import type { Account } from '../../shared/schema';
import { nowISO } from '../fsutil';
import { CashMovementsBook } from './cash';
import type { FeedCadence, FeedCheck, FeedDriver, FeedEarlier, FeedLink, FeedOrdersRead, FeedReadContext } from './driver';
import { checkReading } from './record';
import { OrdersBook } from './t212-orders';
import { Trading212Client, toReading, type T212Config } from './trading212';

/** What the driver asks of the API client. */
export type T212Reader = Pick<Trading212Client, 'summary' | 'positions' | 'cashMovements' | 'readyAt'> & Partial<Pick<Trading212Client, 'orders'>>;

export class Trading212Driver implements FeedDriver {
  readonly id = 'trading-212';
  readonly name = 'Trading 212';
  readonly recording = 'auto';
  readonly cadence: FeedCadence;
  private readonly client: T212Reader;
  private readonly now: () => number;
  private readonly cash: CashMovementsBook;
  private readonly orders: OrdersBook;
  private cashError: string | undefined;

  constructor(
    private readonly cfg: T212Config,
    dir: string,
    opts: { client?: T212Reader; now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.client = opts.client ?? new Trading212Client(cfg, { now: this.now });
    this.cadence = { watchedSeconds: cfg.watchedSeconds, backgroundMinutes: cfg.backgroundMinutes, quietMinutes: cfg.quietMinutes };
    this.cash = new CashMovementsBook(dir, this.now);
    this.orders = new OrdersBook(dir, this.now);
  }

  async load(): Promise<void> {
    await this.cash.load();
    await this.orders.load();
  }

  status(): Pick<FeedStatus, 'environment' | 'cashMovements' | 'cashError' | 'orders'> {
    const cash = this.cash.status;
    const orders = this.orders.status;
    return { environment: this.cfg.environment, ...(cash ? { cashMovements: cash } : {}), ...(this.cashError ? { cashError: this.cashError } : {}), ...(orders ? { orders } : {}) };
  }

  async read(ctx: FeedReadContext): Promise<FeedReading> {
    const summary = await this.client.summary();
    const positions = await this.client.positions();
    const reading = toReading(summary, positions, ctx.at, null);
    reading.accountId = this.link(reading.accountLast4, ctx.store.accounts).accountId;
    await this.refreshCash(ctx);
    this.withContributions(reading, ctx);
    return reading;
  }

  async check(reading: FeedReading, { good, held }: FeedEarlier, ctx: FeedReadContext): Promise<FeedCheck> {
    const check = checkReading(reading, good, held, this.name);
    // A jump may be money paid in that the cash movements do not show yet: read them again, once.
    if (!check.ok && check.reason?.startsWith('The value moved') && (await this.refreshCash(ctx, true))) {
      this.withContributions(reading, ctx);
      return checkReading(reading, good, held, this.name);
    }
    return check;
  }

  async readOrders(ctx: FeedReadContext & { since?: string }): Promise<FeedOrdersRead> {
    const client = this.client;
    if (!client.orders) return { filled: [], leftOut: [], more: false };
    return this.orders.read({ orders: (next) => client.orders!(next), readyAt: (path) => client.readyAt(path) }, ctx);
  }

  /** The app's account for a reading: the one named in .env, else the open Trading 212 account with its last 4 digits. */
  link(last4: string | undefined, accounts: readonly Account[]): FeedLink {
    if (this.cfg.accountId) {
      const named = accounts.find((a) => a.id === this.cfg.accountId);
      return named ? { accountId: named.id } : { accountId: null, problem: `FINANCE_T212_ACCOUNT names "${this.cfg.accountId}", which is not one of your accounts.` };
    }
    const t212 = accounts.filter((a) => a.institutionId === 'trading-212' && a.status === 'open');
    const named4 = this.cfg.accountLast4;
    if (named4) {
      if (last4 && last4 !== named4) return { accountId: null, problem: `The key reads the Trading 212 account ending ${last4}, but FINANCE_T212_ACCOUNT gives one ending ${named4}.` };
      const matches = t212.filter((a) => a.last4 && (a.last4.endsWith(named4) || named4.endsWith(a.last4)));
      if (matches.length === 1) return { accountId: matches[0]!.id };
      return { accountId: null, problem: matches.length > 1 ? `More than one Trading 212 account ends in ${named4}: set FINANCE_T212_ACCOUNT to the app's account id instead.` : `No open Trading 212 account here ends in ${named4}: give the account those last 4 digits, or set FINANCE_T212_ACCOUNT to its account id.` };
    }
    if (!last4) return t212.length === 1 ? { accountId: t212[0]!.id } : { accountId: null, problem: 'Trading 212 did not give an account number: set FINANCE_T212_ACCOUNT to the account its readings belong to.' };
    const matches = t212.filter((a) => a.last4 && (a.last4.endsWith(last4) || last4.endsWith(a.last4)));
    if (matches.length === 1) return { accountId: matches[0]!.id };
    if (matches.length > 1) return { accountId: null, problem: `More than one Trading 212 account ends in ${last4}: set FINANCE_T212_ACCOUNT to the one its readings belong to.` };
    return { accountId: null, problem: `No open Trading 212 account here ends in ${last4}: give the account those last 4 digits, or set FINANCE_T212_ACCOUNT.` };
  }

  /** Read the cash movements again when due; a failure leaves the last ones in use (and says so). */
  private async refreshCash(ctx: FeedReadContext, force = false): Promise<boolean> {
    if (!this.cash.due(force)) return false;
    try {
      await this.cash.refresh(this.client, nowISO(new Date(this.now())), (ms) => ctx.wait(ms));
      this.cashError = undefined;
      return true;
    } catch (err) {
      this.cashError = (err as Error).message;
      return false;
    }
  }

  private withContributions(reading: FeedReading, ctx: FeedReadContext): void {
    if (!reading.accountId) return;
    const paid = this.cash.contributions(reading.currency, ctx.store.transactions(reading.accountId));
    if (paid !== undefined) reading.contributions = paid;
    else delete reading.contributions;
  }
}
