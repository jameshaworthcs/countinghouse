// System status, git, and a server-sent event stream that tells the browser when data changes.

import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { SystemResponse } from '../../shared/api';
import type { ImportRecord } from '../../shared/schema';
import { agentTokenOf, isDemo, type AppContext } from '../context';
import { detectEngines } from '../ingest/engines';
import { publicDemoSystem } from '../publicdemo';
import { resolveTask } from '../../shared/tasks';
import { FORMAT_VERSION } from '../store';
import { systemView } from '../system-view';

export function systemRoutes(ctx: AppContext): Hono {
  const app = new Hono();

  const counts = (): SystemResponse['counts'] => ({
    accounts: ctx.store.accounts.length,
    transactions: ctx.store.transactionCount(),
    balances: ctx.store.balances().length,
    // Yours, as the other counts are: not a statement of a company's accounts alone.
    imports: ctx.store.imports.filter((i) => !ctx.store.companyImport(i)).length,
    figures: ctx.store.figures.length,
  });

  app.get('/system', async (c) => {
    // The public gets a list of allowed fields, and nothing here is asked of the machine for it.
    if (ctx.publicDemo) return c.json(publicDemoSystem({ version: ctx.version, formatVersion: FORMAT_VERSION, counts: counts() }));
    const force = c.req.query('refresh') === '1';
    const [{ engines: legacyEngines }, providers, summaries] = await Promise.all([
      detectEngines({ apiKey: ctx.config.anthropicApiKey, inference: ctx.config.inference, force }),
      ctx.models.registry.listStatuses(ctx.store.settings, { force }),
      ctx.models.registry.summaries({ force }),
    ]);
    const ocr = legacyEngines.find((e) => e.id === 'ocr');
    const engines = [
      ...providers.map((p) => ({
        id: p.id,
        available: p.available,
        detail: p.detail,
        external: p.locality === 'external',
        ...(p.health ? { health: p.health } : {}),
      })),
      ...(ocr ? [ocr] : []),
    ];
    const git = await ctx.git.status();
    const body = systemView({
      version: ctx.version,
      dataDir: ctx.config.dataDir,
      inboxDir: ctx.config.inboxDir,
      workDir: ctx.config.workDir,
      formatVersion: FORMAT_VERSION,
      engines,
      providers,
      selectedEngine: resolveTask('read-document', ctx.store.settings.models.tasks, summaries).engine,
      git: { ...git, ...(ctx.git.lastError ? { lastError: ctx.git.lastError } : {}) },
      inbox: { dir: ctx.config.inboxDir, ...(ctx.inbox?.lastError ? { lastError: ctx.inbox.lastError } : {}) },
      auth: { configured: ctx.auth.configured, method: ctx.auth.method, provider: ctx.oidc?.settings.name ?? null, user: ctx.auth.sessionFrom(c)?.user ?? null },
      counts: counts(),
    }, isDemo(ctx) ? { addresses: ctx.config.inference ? [ctx.config.inference.baseUrl] : [] } : undefined);
    return c.json(body);
  });

  app.get('/git/log', async (c) => c.json(await ctx.git.log(Number(c.req.query('limit') ?? 50))));

  app.post('/git/commit', async (c) => {
    await ctx.git.flush('data: manual commit');
    return c.json(await ctx.git.status());
  });

  app.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      let closed = false;
      // A stream outlives the check that let it in: one opened by a session that has since been signed
      // out, or has run out, is told nothing more.
      const bySession = Boolean(ctx.auth.sessionFrom(c)) && !agentTokenOf(c);
      const send = (event: string, data: unknown) => {
        if (closed) return;
        if (bySession && !ctx.auth.sessionFrom(c)) return stop();
        void stream.writeSSE({ event, data: JSON.stringify(data) });
      };
      const onData = () => send('data', { version: ctx.store.version });
      const onImport = (r: ImportRecord) => send('import', { id: r.id, status: r.status });
      const onJob = (j: { id: string; status: string }) => send('job', { id: j.id, status: j.status });
      const onProposal = (p: { id: string; status: string }) => send('proposal', { id: p.id, status: p.status });
      const onSession = (s: { id: string; status: string; transcript: { events: number } }) => send('session', { id: s.id, status: s.status, events: s.transcript.events });
      const onAsk = (a: { id: string; turnId?: string; status?: string }) => send('ask', a);
      const onFeed = (e?: { feed?: string }) => send('feed', { id: e?.feed ?? 'trading-212' });
      ctx.store.on('change', onData);
      ctx.store.on('reload', onData);
      ctx.imports.on('update', onImport);
      ctx.runner?.on('update', onJob);
      ctx.proposals.on('update', onProposal);
      ctx.sessions.on('update', onSession);
      ctx.ask?.on('update', onAsk);
      ctx.feeds.on('reading', onFeed);
      ctx.feeds.on('status', onFeed);
      const stop = () => {
        closed = true;
        ctx.store.off('change', onData);
        ctx.store.off('reload', onData);
        ctx.imports.off('update', onImport);
        ctx.runner?.off('update', onJob);
        ctx.proposals.off('update', onProposal);
        ctx.sessions.off('update', onSession);
        ctx.ask?.off('update', onAsk);
        ctx.feeds.off('reading', onFeed);
        ctx.feeds.off('status', onFeed);
      };
      stream.onAbort(stop);
      send('hello', { version: ctx.store.version });
      while (!closed) {
        await stream.sleep(25_000);
        send('ping', { t: Date.now() });
      }
    }),
  );

  return app;
}
