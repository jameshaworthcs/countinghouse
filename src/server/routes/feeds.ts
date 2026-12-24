// Live feeds (feeds/): their state, today's readings, "the app is open", a refresh, and the filled
// orders put up for review. Optional: with no key set, the list says so and the rest answer 404.
//
// Beside them, the public market data (feeds/market-data.ts): off unless turned on in Settings, and
// only ever asked for here, by the owner.

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { isISODate, today } from '../../shared/dates';
import type { FeedOrdersSyncResponse, FeedsResponse, FeedTodayResponse, MarketDataRefreshResponse, MarketDataStatus } from '../../shared/feeds';
import type { AppContext } from '../context';
import { FeedError } from '../feeds/driver';
import { StoreError } from '../store';

const Since = z.string().refine((d) => isISODate(d) && d <= today(), { message: 'A day not after today, YYYY-MM-DD' });
const OrdersSync = z.strictObject({ since: Since.optional() });
const MarketRefresh = z.strictObject({ dryRun: z.boolean().optional(), only: z.enum(['fx', 'prices']).optional(), since: Since.optional() });

/** A body that may be left out altogether. */
async function optionalJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  try {
    if (text.trim()) raw = JSON.parse(text);
  } catch {
    throw new StoreError('Request body must be JSON', 400);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new StoreError(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), 400);
  return parsed.data;
}

export function feedRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  const configured = (id: string) => {
    if (!ctx.feeds.knows(id)) throw new StoreError(`No feed called "${id}".`, 404);
    if (!ctx.feeds.isConfigured(id)) throw new StoreError('The Trading 212 feed is optional and not set up here: it needs FINANCE_T212_API_KEY and FINANCE_T212_API_SECRET in .env (docs/SELF_HOSTING.md, "Trading 212 live feed").', 404);
    return id;
  };

  app.get('/', (c) => c.json<FeedsResponse>({ feeds: ctx.feeds.statuses() }));

  // Public exchange rates and fund prices: what is on, what is recorded, and to when.
  app.get('/market-data', (c) => c.json<MarketDataStatus>(ctx.marketData.status()));

  // Fetch what is new, when it is on. `dryRun` says what would be asked, and asks for nothing.
  app.post('/market-data/refresh', async (c) => {
    const body = await optionalJson(c, MarketRefresh);
    return c.json<MarketDataRefreshResponse>(await ctx.marketData.refresh(body));
  });

  app.get('/:id/today', (c) => c.json<FeedTodayResponse>(ctx.feeds.today(configured(c.req.param('id')))));

  // The browser says a page is open and visible (every 30s while it is): read often for a while.
  app.post('/:id/watch', (c) => {
    const id = configured(c.req.param('id'));
    ctx.feeds.watch(id);
    return c.json(ctx.feeds.status(id));
  });

  // Read now, unless a reading was taken in the last few seconds or a rate limit says to wait.
  app.post('/:id/refresh', async (c) => {
    const id = configured(c.req.param('id'));
    await ctx.feeds.refresh(id);
    return c.json(ctx.feeds.status(id));
  });

  // The filled orders not recorded yet, as one import that waits for review. Nothing goes to data/.
  app.post('/:id/orders/sync', async (c) => {
    const id = configured(c.req.param('id'));
    const { since } = await optionalJson(c, OrdersSync);
    try {
      return c.json<FeedOrdersSyncResponse>(await ctx.feeds.syncOrders(id, { ...(since ? { since } : {}) }));
    } catch (err) {
      if (!(err instanceof FeedError)) throw err;
      // The provider's refusal is not the app's own: a refused key must not read as a signed-out session.
      throw new StoreError(err.message, err.status === 429 ? 429 : err.status === 404 || err.status === 409 || err.status === 503 ? err.status : 502);
    }
  });

  return app;
}
