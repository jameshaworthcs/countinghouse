// The Planning Lab (docs/FORMULAS.md §23). The engines run in the browser, over src/shared/planning.ts, so
// a slider answers at once and what you try stays there: the server only says where each tab starts.

import { Hono } from 'hono';
import type { AppContext } from '../context';

export function planningRoutes(ctx: AppContext): Hono {
  const app = new Hono();
  app.get('/defaults', (c) => c.json(ctx.analytics.planning()));
  return app;
}
