// The agent job runner: a small persistent queue (in the work area, not data/), one job at a time,
// through the logged-in claude CLI. It knows what is stale, and it starts jobs on its own only in
// a few conservative cases, each of which can be turned off in Settings → Agents:
//   - a fund or provider you hold that has never been researched;
//   - research older than the staleness setting (at most three refreshes a day);
//   - assumptions still on fallbacks, or past their review date (at most once a week);
//   - insights after imports are committed; a month in review once a month's data is complete.
// Outputs go through the validated write path (records.ts) with provenance naming the job.

import { EventEmitter } from 'node:events';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { LABEL_BATCH } from '../../shared/api';
import { assumptionDef, AssumptionSet } from '../../shared/assumptions';
import { addDays, diffDays, today } from '../../shared/dates';
import type { Analytics } from '../analytics';
import type { AuditActor } from '../../shared/audit';
import { currentActor, currentRequestId, runAs } from '../audit';
import { latestResearch } from '../analytics/research';
import type { Config } from '../config';
import type { JobQueue } from '../context';
import { atomicWrite, nowISO, randomHex } from '../fsutil';
import { recordInstrumentsFromHoldings } from '../instruments';
import { isDestinationApproved } from '../models/registry';
import { ModelRuntime } from '../models/runtime';
import type { ProposalService } from '../proposals';
import { SessionStopped, type SessionLog } from '../sessions';
import { StoreError, type Store } from '../store';
import { callModel, fallbackChoiceOf, fallbackStands, mayFallBack, primaryStands, sessionEngine } from './run-model';
import { ProviderIdSchema } from '../../shared/providers';
import { resolveTask, taskOfJob, type TaskChoice } from '../../shared/tasks';
import type { TranscriptSink } from '../sessions';
import { JOB_DEFS, JOB_KINDS, NothingToDo, outputJsonSchema, REFRESHABLE_KEYS, type JobKind } from './kinds';

export const JobRecordSchema = z.object({
  id: z.string(),
  kind: z.enum(JOB_KINDS),
  label: z.string(),
  params: z.record(z.string(), z.unknown()),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  /** Who started it: you, an agent's token (waits for the budget, like the app's own), or the app. */
  trigger: z.enum(['owner', 'agent', 'post-import', 'schedule', 'stale']),
  privacy: z.enum(['public', 'personal']),
  promptVersion: z.string(),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  durationMs: z.number().optional(),
  model: z.string().optional(),
  /** The engine/provider that ran it: a local provider costs nothing and does not count against the budget. */
  engine: ProviderIdSchema.optional(),
  /** Per-attempt execution ledger so failed/earlier billable attempts count accurately in the budget. */
  attempts: z
    .array(
      z.object({
        engine: ProviderIdSchema,
        billing: z.enum(['local', 'subscription', 'metered']),
        costUsd: z.number().nonnegative().optional(),
        status: z.enum(['succeeded', 'failed', 'cancelled']),
      }),
    )
    .optional(),
  costUsd: z.number().optional(),
  turns: z.number().optional(),
  summary: z.string().optional(),
  written: z.array(z.object({ type: z.string(), id: z.string() })).optional(),
  error: z.string().optional(),
  /** Who queued it, as the audit log names them (its Claude session says so). */
  requestedBy: z.custom<AuditActor>((v) => typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string').optional(),
  /** The audit row of the request that queued it, when a request did: its sessions link back to it. */
  requestId: z.string().optional(),
});
export type JobRecord = z.infer<typeof JobRecordSchema>;

export interface Suggestion {
  kind: JobKind;
  params: Record<string, unknown>;
  label: string;
  reason: string;
  /** Started automatically (subject to the daily limits) when agents are on. */
  auto: boolean;
}

const MAX_KEPT = 300;
/** Jobs that research on the web: they start by themselves only when Settings → Agents allows it. */
const RESEARCH_KINDS = new Set(['research-instrument', 'research-provider', 'refresh-assumptions']);
const MAX_STALE_REFRESH_PER_DAY = 3;
/** Why a job ran, in words (its Claude session). */
export const TRIGGER_WORDS: Record<JobRecord['trigger'], string> = {
  owner: 'You started it',
  agent: 'An agent with one of your tokens started it',
  'post-import': 'After imports were committed',
  schedule: 'Due: started by the app',
  stale: 'Research gone stale: started by the app',
};

/** Who starts the jobs the app starts by itself (the audit log). */
const SCHEDULER = { type: 'app', task: 'agent scheduler' } as const;

/**
 * What a job of each kind costs, measured (docs/AGENTS.md): it stands in for a job that ended
 * without reporting its cost (failed, timed out, cancelled), which still used the plan.
 */
const TYPICAL_COST_USD: Record<string, number> = {
  'refresh-assumptions': 8.5,
  'research-instrument': 1.6,
  'research-provider': 0.7,
  'insights-after-import': 0.3,
  'monthly-review': 0.5,
  'interpret-note': 0.1,
  'label-imports': 0.1,
};

export interface BackgroundBudget {
  perDayUsd: number;
  perMonthUsd: number;
  spentTodayUsd: number;
  spentThisMonthUsd: number;
  /** Whether a job the app starts by itself may start now. */
  open: boolean;
}

export class JobRunner extends EventEmitter implements JobQueue {
  private jobs = new Map<string, JobRecord>();
  private current?: { id: string; abort: AbortController } | undefined;
  private importIds: string[] = [];
  private importTimer?: NodeJS.Timeout | undefined;
  private labelIds: string[] = [];
  private labelTimer?: NodeJS.Timeout | undefined;
  private timer?: NodeJS.Timeout | undefined;
  private firstTick?: NodeJS.Timeout | undefined;
  private stopped = false;
  private writes = new Set<Promise<void>>();
  readonly dir: string;

  constructor(
    private readonly store: Store,
    private readonly analytics: Analytics,
    private readonly config: Config,
    /**
     * autoRun: start due jobs by themselves. paused: queue jobs without running them (tests).
     * proposals: where a job proposes fixes for the owner to apply (JobContext.proposals).
     */
    private readonly opts: { autoRun: boolean; paused?: boolean; proposals?: ProposalService; sessions?: SessionLog; models?: ModelRuntime } = { autoRun: true },
  ) {
    super();
    this.dir = path.join(config.workDir, 'jobs');
    this.models = opts.models ?? ModelRuntime.fromConfig(config);
  }
  private readonly models: ModelRuntime;

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    for (const f of (await readdir(this.dir)).filter((x) => x.endsWith('.json'))) {
      try {
        const job = JobRecordSchema.parse(JSON.parse(await readFile(path.join(this.dir, f), 'utf8')));
        // A job interrupted by a restart goes back in the queue.
        if (job.status === 'running') job.status = 'queued';
        this.jobs.set(job.id, job);
      } catch {
        // an unreadable job record is ignored
      }
    }
    if (this.opts.autoRun) {
      this.timer = setInterval(() => void runAs(SCHEDULER, () => this.tick()), 6 * 3600_000);
      this.timer.unref();
      this.firstTick = setTimeout(() => void runAs(SCHEDULER, () => this.tick()), 20_000);
      this.firstTick.unref();
    }
    this.pump();
  }

  /** Whether due jobs start by themselves (a serving instance over real data). */
  get startsJobs(): boolean {
    return this.opts.autoRun;
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.firstTick);
    clearTimeout(this.importTimer);
    clearTimeout(this.labelTimer);
    this.current?.abort.abort();
  }

  /** Wait for any in-flight job record writes to finish (useful in tests and shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.writes]);
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): JobRecord | undefined {
    return this.jobs.get(id);
  }

  private async save(job: JobRecord): Promise<void> {
    this.jobs.set(job.id, job);
    if (this.stopped) return;
    const write = (async () => {
      await atomicWrite(path.join(this.dir, `${job.id}.json`), JSON.stringify(job, null, 1));
      this.emit('update', job);
      // Keep the most recent records.
      const all = this.list();
      for (const old of all.slice(MAX_KEPT)) {
        if (old.status === 'queued' || old.status === 'running') continue;
        this.jobs.delete(old.id);
        await rm(path.join(this.dir, `${old.id}.json`), { force: true });
      }
    })();
    this.writes.add(write);
    try {
      await write;
    } finally {
      this.writes.delete(write);
    }
  }

  /** The job of this kind and params that is queued or running: starting it again returns this one. */
  pending(kind: string, params: Record<string, unknown> = {}): JobRecord | undefined {
    return [...this.jobs.values()].find((j) => j.kind === kind && JSON.stringify(j.params) === JSON.stringify(params) && (j.status === 'queued' || j.status === 'running'));
  }

  enqueue(input: { kind: string; params?: Record<string, unknown>; trigger: JobRecord['trigger'] }): JobRecord | undefined {
    const kind = input.kind as JobKind;
    const def = JOB_DEFS[kind];
    if (!def) throw new Error(`Unknown job kind ${input.kind}`);
    // Naming imports has its own switch, off until you turn it on; it does not need agents on.
    if (kind === 'label-imports' ? !this.store.settings.agents.labelImports : !this.store.settings.agents.enabled && input.trigger !== 'owner') return undefined;
    const params = input.params ?? {};
    const same = this.pending(kind, params);
    if (same) return same;
    const job: JobRecord = {
      id: `job_${Date.now().toString(36)}${randomHex(3)}`,
      kind,
      label: def.label({ store: this.store, params }),
      params,
      status: 'queued',
      trigger: input.trigger,
      privacy: def.privacy,
      promptVersion: def.promptVersion,
      createdAt: nowISO(),
      requestedBy: currentActor(),
    };
    const requestId = currentRequestId();
    if (requestId) job.requestId = requestId;
    void this.save(job).then(
      () => {
        if (!this.stopped) this.pump();
      },
      (err) => {
        if (!this.stopped) console.error(`[agents] failed to save job ${job.id}: ${(err as Error).message}`);
      },
    );
    return job;
  }

  async cancel(id: string): Promise<JobRecord> {
    const job = this.jobs.get(id);
    if (!job) throw new StoreError('Unknown job', 404);
    if (job.status === 'running' && this.current?.id === id) this.current.abort.abort();
    if (job.status === 'queued' || job.status === 'running') await this.save({ ...job, status: 'cancelled', finishedAt: nowISO() });
    return this.jobs.get(id)!;
  }

  rerun(id: string, trigger: 'owner' | 'agent' = 'owner'): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job) throw new StoreError('Unknown job', 404);
    return this.enqueue({ kind: job.kind, params: job.params, trigger });
  }

  /**
   * An import was committed (or filed with nothing new): with naming on, Claude names it once
   * imports stop arriving for a while.
   */
  onImportFiled(importId: string): void {
    if (!this.store.settings.agents.labelImports || !this.opts.autoRun) return;
    if (this.store.imports.find((i) => i.id === importId)?.label || this.labelIds.includes(importId)) return;
    this.labelIds.push(importId);
    clearTimeout(this.labelTimer);
    this.labelTimer = setTimeout(() => {
      const ids = [...this.labelIds];
      this.labelIds = [];
      runAs(SCHEDULER, () => {
        for (let i = 0; i < ids.length; i += LABEL_BATCH) this.enqueue({ kind: 'label-imports', params: { importIds: ids.slice(i, i + LABEL_BATCH) }, trigger: 'post-import' });
      });
    }, 60_000);
    this.labelTimer.unref();
  }

  /** An import was committed: insights follow once imports stop arriving for a while. */
  onImportCommitted(importId: string): void {
    if (!this.store.settings.agents.enabled || !this.store.settings.agents.insightsAfterImport || !this.opts.autoRun) return;
    // An import of a company's accounts alone has nothing of yours to look at.
    const imported = this.store.imports.find((i) => i.id === importId);
    if (imported && this.store.companyImport(imported)) return;
    this.importIds.push(importId);
    clearTimeout(this.importTimer);
    this.importTimer = setTimeout(() => {
      const ids = [...this.importIds];
      this.importIds = [];
      runAs(SCHEDULER, () => {
        this.enqueue({ kind: 'insights-after-import', params: { importIds: ids }, trigger: 'post-import' });
        void this.tick();
      });
    }, 120_000);
    this.importTimer.unref();
  }

  /** What jobs started by the app itself have spent today and this month, against the budget. */
  budget(on: string = today()): BackgroundBudget {
    const settings = this.store.settings.agents;
    let day = 0;
    let month = 0;
    const isLocalEngine = (engine: string | undefined) => engine === 'inference' || this.models.registry.get(engine ?? '')?.meta.billing === 'local';
    for (const j of this.list()) {
      if (j.trigger === 'owner' || j.status === 'queued') continue;
      const when = (j.startedAt ?? j.createdAt).slice(0, 10);
      if (when.slice(0, 7) !== on.slice(0, 7)) continue;
      let cost = 0;
      if (j.attempts?.length) {
        for (const a of j.attempts) {
          if (a.billing === 'local') continue;
          // Metered/Claude attempts report costUsd; subscription providers without USD cost use typical fallback only for Claude, else small nominal unit.
          cost += a.costUsd ?? (a.engine === 'claude-cli' ? (TYPICAL_COST_USD[j.kind] ?? 1) : 0.25);
        }
      } else {
        if (isLocalEngine(j.engine)) continue;
        // A running job, or one that ended without a cost, counts at what its kind typically costs.
        cost = j.costUsd ?? (j.status === 'running' || j.status === 'failed' || (j.status === 'cancelled' && j.startedAt) ? (TYPICAL_COST_USD[j.kind] ?? 1) : 0);
      }
      month += cost;
      if (when === on) day += cost;
    }
    const round = (v: number) => Math.round(v * 100) / 100;
    return {
      perDayUsd: settings.backgroundBudgetPerDayUsd,
      perMonthUsd: settings.backgroundBudgetPerMonthUsd,
      spentTodayUsd: round(day),
      spentThisMonthUsd: round(month),
      open: day < settings.backgroundBudgetPerDayUsd && month < settings.backgroundBudgetPerMonthUsd,
    };
  }

  /**
   * The queued job to run next: yours first and never held back, then free local jobs, then the
   * app's own billable jobs within the budget, oldest first. Months in review go oldest month first.
   */
  nextJob(): JobRecord | undefined {
    const queued = this.list()
      .filter((j) => j.status === 'queued')
      .sort((a, b) => Number(b.trigger === 'owner') - Number(a.trigger === 'owner') || a.createdAt.localeCompare(b.createdAt));
    const open = this.budget().open;
    const autoResearch = this.store.settings.agents.autoResearch;
    const summaries = this.models.registry.cachedSummaries();
    const isLocalTask = (kind: JobKind) => {
      const task = taskOfJob(kind);
      if (!task) return false;
      const choice = resolveTask(task, this.store.settings.models.tasks, summaries);
      return this.models.registry.get(choice.engine)?.meta.billing === 'local' || choice.engine === 'inference';
    };
    const runnable = queued.filter((j) => j.trigger === 'owner' || ((open || isLocalTask(j.kind)) && (autoResearch || !RESEARCH_KINDS.has(j.kind))));
    const next = runnable[0];
    if (next?.kind !== 'monthly-review') return next;
    return runnable.filter((j) => j.kind === 'monthly-review').sort((a, b) => String(a.params.month).localeCompare(String(b.params.month)) || a.createdAt.localeCompare(b.createdAt))[0];
  }

  private pump(): void {
    if (this.current || this.opts.paused) return;
    const next = this.nextJob();
    if (!next) return;
    const abort = new AbortController();
    this.current = { id: next.id, abort };
    // Everything the job writes is the job's doing (the audit log), whoever's request started it.
    void runAs({ type: 'job', jobId: next.id, kind: next.kind, trigger: next.trigger, label: next.label }, () => this.run(next, abort.signal)).finally(() => {
      this.current = undefined;
      this.pump();
    });
  }

  private async run(queued: JobRecord, signal: AbortSignal): Promise<void> {
    const def = JOB_DEFS[queued.kind];
    const started = Date.now();
    let job: JobRecord = { ...queued, status: 'running', startedAt: nowISO() };
    delete job.error;
    await this.save(job);
    const scratch = path.join(this.config.workDir, 'agent', job.id);
    try {
      await rm(scratch, { recursive: true, force: true });
      await mkdir(scratch, { recursive: true, mode: 0o700 });
      const ctx = { store: this.store, analytics: this.analytics, params: job.params, scratch, ...(this.opts.proposals ? { proposals: this.opts.proposals } : {}) };
      // A job with nothing left to do ends here (NothingToDo), before checking providers.
      const prompt = await Promise.resolve(def.prepare(ctx));
      // The job's model: Settings → Models for its task (src/shared/tasks.ts).
      const task = taskOfJob(job.kind);
      if (!task) throw new Error(`Job kind "${job.kind}" is not mapped to any model task.`);
      const summaries = await this.models.registry.summaries();
      const choice = resolveTask(task, this.store.settings.models.tasks, summaries);
      const primaryProvider = this.models.registry.get(choice.engine);
      if (!primaryProvider) throw new Error(`Model provider "${choice.engine}" is not configured.`);
      if (choice.engine !== 'inference') {
        const st = await this.models.registry.statusOf(choice.engine);
        // With a fallback chosen, the attempt says it is not available, and the stand-in has its turn.
        if (!st.available && !choice.fallback) throw new Error(`${primaryProvider.meta.label} is not available; this job needs it (${st.detail}).`);
      }
      const attempts: NonNullable<JobRecord['attempts']> = [];
      try {
        job = { ...job, engine: choice.engine, attempts };
        await this.save(job);
        const call = {
          task,
          models: this.models,
          getSettings: () => this.store.settings,
          cwd: scratch,
          prompt,
          systemPrompt: def.systemPrompt,
          schema: outputJsonSchema(def),
          tools: def.tools,
          reads: def.reads,
          timeoutMs: this.store.settings.agents.timeoutSeconds * 1000,
          signal,
          checkOutput: (output: unknown) => {
            const r = def.output.safeParse(output);
            return r.success ? null : z.prettifyError(r.error);
          },
        };
        // One run on one engine is a session, with its transcript (sessions.ts): the model's answer,
        // the app's check of it, and what was written from it.
        let lastSession: string | undefined;
        const attempt = async (c: TaskChoice, fallback?: { fallbackOf?: string; fallbackReason: string }) => {
          const billing = this.models.registry.get(c.engine)?.meta.billing ?? 'subscription';
          // Every call's cost as it comes, so a run that fails at a later step still counts what it spent.
          let accumulatedCost: number | undefined;
          const onCost = (n: number) => (accumulatedCost = (accumulatedCost ?? 0) + n);
          const now = () => this.store.settings;
          const stillAllowed = fallback ? fallbackStands(task, choice, c, now, summaries) : primaryStands(task, c, now, summaries);
          const ask = (text: string, transcript: TranscriptSink | undefined) => callModel({ ...call, onCost, stillAllowed }, c, transcript, text);
          // An answer the app can check that is wrong is asked for once more, with what is wrong.
          const runOnce = async (transcript: TranscriptSink | undefined) => {
            const first = await ask(prompt, transcript);
            if (!def.check || !def.recheck) return { res: first, unresolved: [] as string[] };
            const problems = await def.check(ctx, def.output.parse(first.output));
            transcript?.write({ type: 'finance.check', attempt: 1, problems, recheck: problems.length > 0 });
            if (!problems.length) return { res: first, unresolved: [] as string[] };
            const second = await ask(`${prompt}\n\n${def.recheck(problems, first.output)}`, transcript);
            const unresolved = await def.check(ctx, def.output.parse(second.output));
            transcript?.write({ type: 'finance.check', attempt: 2, problems: unresolved, recheck: false });
            const add = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
            const costUsd = add(first.costUsd, second.costUsd);
            const turns = add(first.turns, second.turns);
            return { res: { ...second, ...(costUsd !== undefined ? { costUsd } : {}), ...(turns !== undefined ? { turns } : {}), durationMs: first.durationMs + second.durationMs }, unresolved };
          };
          // What the answer becomes: records written and proposals made, in the transcript too.
          const runAll = async (transcript: TranscriptSink | undefined) => {
            const { res, unresolved } = await runOnce(transcript);
            // Guard against late results after Stop/shutdown.
            if (signal.aborted) throw new Error('Cancelled');
            const output = def.output.parse(res.output);
            const outcome = await def.apply(ctx, output, { setBy: 'agent', model: res.model, engine: res.engine, promptVersion: def.promptVersion, jobId: job.id, ...(res.inference ? { inference: res.inference } : {}) }, unresolved);
            const proposed = this.opts.proposals?.list().pending.filter((v) => v.proposal.provenance.jobId === job.id).map((v) => ({ id: v.proposal.id, title: v.proposal.title })) ?? [];
            transcript?.write({ type: 'finance.applied', summary: outcome.summary, written: outcome.result?.written ?? [], ...(proposed.length ? { proposals: proposed } : {}), ...(unresolved.length ? { unresolved } : {}) });
            return { res, outcome };
          };
          const session = await this.opts.sessions?.start({
            kind: 'job',
            title: job.label,
            jobKind: job.kind,
            jobId: job.id,
            ...sessionEngine(c, def.tools, this.models.registry.get(c.engine)?.meta, { task, reads: def.reads, cwd: scratch }),
            promptVersion: def.promptVersion,
            privacy: def.privacy,
            startedBy: { actor: job.requestedBy ?? currentActor(), reason: TRIGGER_WORDS[job.trigger] },
            ...(job.requestId ? { requestId: job.requestId } : {}),
            ...(fallback?.fallbackOf ? { fallbackOf: fallback.fallbackOf } : {}),
            ...(fallback ? { fallbackReason: fallback.fallbackReason } : {}),
          });
          lastSession = session?.id;
          // The files the job was given (its scratch directory), kept with the session.
          await session?.keepInputs(scratch);
          try {
            const out = await (session ? session.run(runAll, signal) : runAll(undefined));
            attempts.push({ engine: c.engine, billing, ...(out.res.costUsd !== undefined ? { costUsd: out.res.costUsd } : {}), status: 'succeeded' });
            job = { ...job, attempts: [...attempts] };
            await this.save(job);
            return out;
          } catch (err) {
            const stopped = signal.aborted || err instanceof SessionStopped;
            attempts.push({ engine: c.engine, billing, ...(accumulatedCost !== undefined ? { costUsd: accumulatedCost } : {}), status: stopped ? 'cancelled' : 'failed' });
            job = { ...job, attempts: [...attempts] };
            await this.save(job);
            throw err;
          }
        };
        let fellBack: string | undefined;
        let ran: Awaited<ReturnType<typeof attempt>>;
        try {
          ran = await attempt(choice);
        } catch (err) {
          // The primary provider could not, and this task may fall back (Settings → Models).
          const fb = fallbackChoiceOf(task, choice, this.store.settings, summaries);
          const fbProvider = fb ? this.models.registry.get(fb.engine) : undefined;
          const fbAvailable = fbProvider ? (await this.models.registry.statusOf(fbProvider.meta.id)).available && (def.privacy === 'public' || isDestinationApproved(fbProvider.meta, this.store.settings)) : false;
          const budgetAllows = job.trigger === 'owner' || fbProvider?.meta.billing === 'local' || this.budget().open;
          if (!fb || !budgetAllows || !mayFallBack(choice, err, fbAvailable, signal)) throw err;
          fellBack = (err as Error).message;
          ran = await attempt(fb, { ...(lastSession ? { fallbackOf: lastSession } : {}), fallbackReason: fellBack });
        }
        const { res, outcome } = ran;
        const fbLabel = this.models.registry.get(res.engine)?.meta.label ?? res.engine;
        job = { ...job, engine: res.engine, attempts: [...attempts] };
        job = {
          ...job,
          status: 'succeeded',
          finishedAt: nowISO(),
          durationMs: Date.now() - started,
          model: res.model,
          ...(res.costUsd !== undefined ? { costUsd: Math.round(res.costUsd * 10_000) / 10_000 } : {}),
          ...(res.turns !== undefined ? { turns: res.turns } : {}),
          summary: fellBack ? `${outcome.summary} (${fbLabel} did it: ${fellBack})` : outcome.summary,
          written: outcome.result?.written ?? [],
        };
      } catch (innerErr) {
        job = { ...job, attempts: [...attempts] };
        throw innerErr;
      }
    } catch (err) {
      const cancelled = signal.aborted || err instanceof SessionStopped || this.jobs.get(job.id)?.status === 'cancelled';
      if (err instanceof NothingToDo && !cancelled) job = { ...job, status: 'succeeded', finishedAt: nowISO(), durationMs: Date.now() - started, summary: err.message, written: [] };
      else job = { ...job, status: cancelled ? 'cancelled' : 'failed', finishedAt: nowISO(), durationMs: Date.now() - started, error: (err as Error).message.slice(0, 2000) };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    await this.save(job);
  }

  /**
   * The complete months before the latest with no standing review by this prompt version or a later
   * one: what "Write reviews for earlier months" queues, oldest first, each written as of its end.
   */
  catchUpMonths(on: string = today()): string[] {
    const complete = this.analytics.coverageIndex.summary(13, on).completeMonths;
    const latest = complete[complete.length - 1];
    const version = (v: string | undefined) => Number(/-(\d+)$/.exec(v ?? '')?.[1] ?? 0);
    const current = version(JOB_DEFS['monthly-review'].promptVersion);
    const reviewed = new Set(this.store.insights.filter((i) => i.kind === 'month-review' && i.status === 'active' && i.subject.month && version(i.provenance.promptVersion) >= current).map((i) => i.subject.month!));
    return complete.filter((m) => m !== latest && !reviewed.has(m));
  }

  // ─── What is stale, and what runs by itself ──────────────────────────────────────────────────

  suggestions(on: string = today()): Suggestion[] {
    const out: Suggestion[] = [];
    const staleDays = this.store.settings.agents.researchStaleAfterDays;
    const age = (createdAt: string) => diffDays(createdAt.slice(0, 10), on);
    for (const i of this.store.instruments) {
      const facts = latestResearch(this.store, 'instrument.facts', { instrumentId: i.id });
      if (!facts) out.push({ kind: 'research-instrument', params: { instrumentId: i.id }, label: `Research ${i.name}`, reason: 'Never researched', auto: true });
      else if (age(facts.createdAt) > staleDays) out.push({ kind: 'research-instrument', params: { instrumentId: i.id }, label: `Research ${i.name}`, reason: `Last researched ${age(facts.createdAt)} days ago`, auto: true });
    }
    const providers = new Map<string, Set<string>>();
    for (const a of this.store.accounts.filter((x) => x.status === 'open' && x.institutionId)) {
      const meta = ACCOUNT_TYPE_META[a.type];
      const wantsRates = a.type === 'savings' || a.type === 'cash_isa';
      const wantsFees = meta.balanceMode === 'market' && a.type !== 'db_pension' && a.type !== 'state_pension' && a.type !== 'property' && a.type !== 'other_asset' && a.type !== 'crypto';
      if (wantsRates || wantsFees) (providers.get(a.institutionId!) ?? providers.set(a.institutionId!, new Set()).get(a.institutionId!)!).add(wantsRates ? 'rates' : 'fees');
    }
    for (const [institutionId, wants] of providers) {
      const inst = this.store.institution(institutionId);
      if (!inst || inst.kind === 'government') continue;
      const latest = [...wants].map((w) => latestResearch(this.store, w === 'rates' ? 'provider.rates' : 'provider.fees', { institutionId }));
      const missing = latest.some((r) => !r);
      const oldest = latest.filter((r) => r).map((r) => age(r!.createdAt));
      if (missing) out.push({ kind: 'research-provider', params: { institutionId }, label: `Research ${inst.name}`, reason: `No ${[...wants].join(' or ')} researched yet`, auto: true });
      else if (Math.max(...oldest) > staleDays) out.push({ kind: 'research-provider', params: { institutionId }, label: `Research ${inst.name}`, reason: `Last researched ${Math.max(...oldest)} days ago`, auto: true });
    }
    const set = new AssumptionSet(this.store.assumptions, on);
    const onFallback = REFRESHABLE_KEYS.filter((k) => !k.startsWith('return.') && set.resolve(k).source === 'fallback');
    const classFallback = ['equity', 'bond'].filter((c) => set.resolve('return.expected', { assetClass: c as 'equity' }).source === 'fallback');
    const stale = set.active().filter((a) => a.provenance.setBy !== 'owner' && a.reviewBy && a.reviewBy < on);
    if (onFallback.length || classFallback.length || stale.length) {
      out.push({
        kind: 'refresh-assumptions',
        params: {},
        label: 'Refresh modelling assumptions',
        reason: stale.length
          ? `${stale.length} assumption${stale.length > 1 ? 's' : ''} past ${stale.length > 1 ? 'their' : 'its'} review date`
          : `Still on fallbacks: ${[...onFallback.map((k) => assumptionDef(k)?.label.toLowerCase() ?? k), ...classFallback.map((c) => `${c === 'equity' ? 'share' : c} returns`)].join(', ')}`,
        auto: true,
      });
    }
    const month = this.analytics.coverage().lastCompleteMonth;
    if (month && this.store.settings.agents.monthlyReview && !this.store.insights.some((i) => i.kind === 'month-review' && i.subject.month === month && i.status !== 'dismissed')) {
      out.push({ kind: 'monthly-review', params: { month }, label: `Month in review: ${month}`, reason: 'Every account has data for the whole month', auto: true });
    }
    return out;
  }

  /** Start what is due: at most a few research refreshes a day, assumptions at most weekly. */
  async tick(on: string = today()): Promise<void> {
    // Jobs held back yesterday by the budget may start today.
    this.pump();
    if (!this.store.settings.agents.enabled || !this.opts.autoRun) return;
    // Commits and start-up record the funds held as instruments; this catches holdings changed
    // outside the app since, before looking for research to do.
    try {
      await recordInstrumentsFromHoldings(this.store);
    } catch (err) {
      console.error(`[agents] could not record instruments from holdings: ${(err as Error).message}`);
    }
    const recent = this.list().filter((j) => j.createdAt.slice(0, 10) >= addDays(on, -1) && j.trigger !== 'owner');
    let refreshBudget = MAX_STALE_REFRESH_PER_DAY - recent.filter((j) => j.trigger === 'stale').length;
    const staleDays = this.store.settings.agents.researchStaleAfterDays;
    for (const s of this.suggestions(on)) {
      if (!s.auto) continue;
      // Research runs when you ask for it, unless you let it start by itself.
      if (RESEARCH_KINDS.has(s.kind) && !this.store.settings.agents.autoResearch) continue;
      if (s.kind === 'refresh-assumptions' && this.list().some((j) => j.kind === 'refresh-assumptions' && j.createdAt.slice(0, 10) >= addDays(on, -7))) continue;
      // The same job ran successfully within the staleness window: it recorded what it could find,
      // and running it again by itself would only spend the plan (the owner can still rerun it).
      const last = this.list().find((j) => j.kind === s.kind && JSON.stringify(j.params) === JSON.stringify(s.params));
      if (last?.status === 'succeeded' && diffDays((last.finishedAt ?? last.createdAt).slice(0, 10), on) < staleDays) continue;
      const neverDone = /Never|No .* researched/.test(s.reason);
      if (!neverDone && s.kind !== 'monthly-review') {
        if (refreshBudget <= 0) continue;
        refreshBudget--;
      }
      // A failed job is not retried by itself within a day.
      if (this.list().some((j) => j.kind === s.kind && JSON.stringify(j.params) === JSON.stringify(s.params) && j.status === 'failed' && j.createdAt.slice(0, 10) >= addDays(on, -1))) continue;
      this.enqueue({ kind: s.kind, params: s.params, trigger: neverDone || s.kind === 'monthly-review' ? 'schedule' : 'stale' });
    }
    await this.flush();
  }
}
