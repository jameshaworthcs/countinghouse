// Suggesting categories for the payments the rules leave (src/shared/tasks.ts), on the local model
// unless you allow an outside provider for it (Ask has routes of its own: routes/ask.ts). Yours to
// start, signed in; no agent token can.

import { Hono, type Context } from 'hono';
import { agentTokenOf, type AppContext } from '../context';
import { StoreError } from '../store';
import { leftUncategorised, suggestCategories, type SuggestResult } from '../suggest';

export function modelRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  let last: (SuggestResult & { at: string }) | { error: string; at: string } | undefined;
  let running = false;

  /** Only you start these, signed in: no agent token can. */
  const yours = (c: Context) => {
    if (agentTokenOf(c)) throw new StoreError('Only you can start this, signed in.', 403);
  };

  /** How many payment descriptions the rules leave, and the last run's outcome. */
  app.get('/suggest-categories', (c) => c.json({ waiting: leftUncategorised(ctx.store).length, running, last: last ?? null }));

  /** Start a run: the model reads each description, and what it suggests becomes a proposal. */
  app.post('/suggest-categories', (c) => {
    yours(c);
    if (running) throw new StoreError('Categories are being suggested already.', 409);
    const blocked = ctx.models.whyNot('suggest-categories', ctx.store.settings);
    if (blocked) throw new StoreError(blocked.message, blocked.status);
    running = true;
    void suggestCategories(ctx.store, ctx.config, ctx.proposals, { sessions: ctx.sessions, models: ctx.models })
      .then((r) => (last = { ...r, at: new Date().toISOString() }))
      .catch((err: Error) => (last = { error: err.message, at: new Date().toISOString() }))
      .finally(() => (running = false));
    return c.json({ running: true }, 202);
  });

  return app;
}
