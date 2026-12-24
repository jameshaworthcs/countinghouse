// Questions about a company (docs/ARCHITECTURE.md, "Company Ask"): a conversation about one company whose
// books are kept here, answered from those books and nothing else. It is not Ask (ask.ts), which is about
// your money, and shares nothing with it that holds data:
//
// - its tools are the company's own (company-ask-tools.ts), given a scope over the one company asked about;
//   the loop refuses any other (models/tool-loop.ts, `HOST_TOOLS`), Ask's among them;
// - its conversations and transcripts are kept under the company, `company-ask/<company>/`, never in
//   Ask's; a conversation is found only through its own company;
// - it has a task of its own in Settings → Models (`company-ask`), so which model it runs on, and what may
//   be sent where, is decided apart.
//
// As in Ask, a question is answered step by step, every sum is the app's, a figure is marked computed only
// when a tool's result holds it, and one question runs at a time.

import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CompanyAskConversation, CompanyAskListResponse } from '../shared/api';
import type { AskAnswer, AskModel, AskStep, AskTurn } from '../shared/ask';
import { actorName, type AuditActor } from '../shared/audit';
import { today } from '../shared/dates';
import { resolveTask, TASKS, type TaskChoice } from '../shared/tasks';
import { fallbackChoiceOf, fallbackStands } from './agents/run-model';
import type { BalanceEngine } from './analytics/balances';
import { currentActor, currentRequestId } from './audit';
import { checkCompanyFigures } from './company-ask-figures';
import { COMPANY_ASK_TOOLS, COMPANY_TOOL_HELP, companyOpening, companyScope, companyToolArgs, runCompanyTool, type CompanyScope } from './company-ask-tools';
import type { Config } from './config';
import { atomicWrite, nowISO, randomHex } from './fsutil';
import { isDestinationApproved } from './models/registry';
import { isFallbackEligibleError, type ModelRuntime } from './models/runtime';
import type { HostTool } from './models/tool-loop';
import { ProviderUnavailableError } from './models/types';
import { SessionStopped, type Session, type SessionLog, type TranscriptSink } from './sessions';
import { StoreError, type Store } from './store';

export const COMPANY_ASK_PROMPT_VERSION = 'company-ask-1';

const RESULT_CHARS = 12_000;
const HISTORY_CHARS = 60_000;
const SWEEP_EVERY_MS = 6 * 3600_000;
const TIMEOUT_MS = 10 * 60_000;

// ─── The prompt (company-ask-1) ──────────────────────────────────────────────────────────────────────

export function companySystemPrompt(maxToolCalls: number): string {
  return `You answer questions about one company's books, for the person who runs it, in a private UK app. You look things up with the app's tools: the app runs them on the company's own books and gives you the results.

You know only what these tools give: the company's books. You have nothing of its director's own money, tax or accounts, and nothing of any other company. If you are asked about those, set cannotAnswer and say this answers only about this company.

You work one step at a time. Each step is either:
- step "call": one tool, its args (every arg you do not use is null), and in why a few words on what you are looking for. The app answers with the result.
- step "answer": your answer, in answer, figures, confidence, caveats and cannotAnswer (tool, and every arg, null).

Tools:
${COMPANY_ASK_TOOLS.map((t) => `- ${COMPANY_TOOL_HELP[t]}`).join('\n')}

Rules:
- Every figure in your answer is from a tool's result, quoted as the result gives it, with the number of the step it came from (figures[].step). Never add up, subtract, project or estimate a figure yourself.
- Say when something is not ready, and what stops it: a figure from books with things to put right may change.
- Do not advise on whether to do something, or on the law beyond what a result says. This is not tax or legal advice: say so in caveats when the question asks for it.
- When the results cannot answer it, set cannotAnswer and say what is missing.
- Write money as £1,234.56, and dates as 31 March 2026. Plain British English, short: a sentence or two, then the figures.
- Your first step for each question is a call: look before you answer. At most ${maxToolCalls} tool calls for one question; then answer from what you have.
- In an answer, give confidence (high, medium or low), and figures and caveats (empty lists when there are none).
- An earlier question in the conversation and its answer are context: a follow-up keeps their subject.`;
}

const nullable = (type: string) => ({ type: [type, 'null'] });
/** The answer's own fields in a step (the rest are the loop's: step, why, tool, args), as Ask's. */
const ANSWER_FIELDS = {
  answer: nullable('string'),
  figures: { type: ['array', 'null'], items: { type: 'object', additionalProperties: false, required: ['label', 'value', 'step'], properties: { label: { type: 'string' }, value: { type: 'string' }, step: nullable('integer') } } },
  confidence: { type: ['string', 'null'], enum: ['high', 'medium', 'low', null] },
  caveats: { type: ['array', 'null'], items: { type: 'string' } },
  cannotAnswer: nullable('boolean'),
};
const AnswerOut = z.object({
  answer: z.string().nullable().default(null),
  figures: z.array(z.object({ label: z.string(), value: z.string(), step: z.number().int().nullable().default(null) })).nullable().default(null),
  confidence: z.enum(['high', 'medium', 'low']).nullable().default(null),
  caveats: z.array(z.string()).nullable().default(null),
  cannotAnswer: z.boolean().nullable().default(null),
});

/**
 * The answer as it is kept: a figure in no tool's result, in its list or in its words, is the model's own,
 * so the answer's confidence is low and a caveat says why, naming the amounts.
 */
function answerOf(raw: unknown, steps: AskStep[], conversation: { questions: string[]; earlier: AskStep[] }): AskAnswer {
  const out = AnswerOut.parse(raw);
  const answer = (out.answer ?? '').trim() || 'It gave no answer.';
  const { figures, madeUp } = checkCompanyFigures({ answer, figures: out.figures }, steps, conversation);
  const listed = figures.filter((f) => !f.computed);
  // An amount both listed and said is one figure.
  const words = madeUp.filter((a) => !listed.some((f) => f.value.includes(a)));
  const own = listed.length + words.length;
  const said = out.confidence ?? 'low';
  const caveats = (out.caveats ?? []).slice(0, 8).map((x) => x.slice(0, 500));
  const named = [...listed.map((f) => f.value), ...words].slice(0, 5).join(', ');
  return {
    answer,
    figures,
    confidence: own ? 'low' : said,
    ...(own && said !== 'low' ? { modelConfidence: said } : {}),
    caveats: own ? [`${own === 1 ? 'One figure is' : `${own} figures are`} not in what the app gave the model (${named}${own > 5 ? '…' : ''}): worked out by the model itself, so check ${own === 1 ? 'it' : 'them'}.`, ...caveats] : caveats,
    cannotAnswer: Boolean(out.cannotAnswer),
  };
}

const questionText = (question: string) => ['The owner asks about the company:', '"""', question, '"""'].join('\n');

// ─── The service ─────────────────────────────────────────────────────────────────────────────────────

interface Running {
  conversation: CompanyAskConversation;
  turnId: string;
  abort: AbortController;
  session?: Session | undefined;
}

export class CompanyAskService extends EventEmitter {
  private readonly conversations = new Map<string, CompanyAskConversation>();
  private queue: { conversation: CompanyAskConversation; turnId: string }[] = [];
  private running?: Running | undefined;
  private sweepTimer?: NodeJS.Timeout | undefined;
  private wide = false;
  readonly dir: string;

  constructor(
    private readonly store: Store,
    /** A company's own balance engine (analytics/company-accounts.ts): over its accounts alone. */
    private readonly engineOf: (companyId: string) => Pick<BalanceEngine, 'balanceOn' | 'statementFor'>,
    private readonly config: Pick<Config, 'workDir'>,
    private readonly sessions: SessionLog,
    private readonly models: ModelRuntime,
  ) {
    super();
    this.dir = path.join(config.workDir, 'company-ask');
  }

  async init(opts: { sweep?: boolean } = {}): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const companyId of (await readdir(this.dir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)) {
      for (const f of (await readdir(path.join(this.dir, companyId))).filter((x) => x.endsWith('.json'))) {
        try {
          const c = JSON.parse(await readFile(path.join(this.dir, companyId, f), 'utf8')) as CompanyAskConversation;
          // Under another company's directory (moved by hand), it is nobody's.
          if (typeof c.id !== 'string' || !Array.isArray(c.turns) || c.companyId !== companyId) continue;
          const cut = c.turns.filter((t) => t.status === 'running' || t.status === 'queued');
          for (const t of cut) Object.assign(t, { status: 'failed', error: 'Stopped when the app restarted.', finishedAt: t.finishedAt ?? nowISO() });
          this.conversations.set(c.id, c);
          if (cut.length) await this.save(c);
        } catch {
          console.warn(`[company-ask] ignoring unreadable conversation ${companyId}/${f}`);
        }
      }
    }
    if (opts.sweep !== false) {
      await this.sweep();
      this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
      this.sweepTimer.unref();
    }
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    this.running?.abort.abort();
  }

  /**
   * The canary of the test that a question about a company reaches nothing of yours: from now on its tools
   * are given the store itself, so that test must fail. Refused outside Vitest, and ESLint refuses it
   * outside tests/ (as `Store.widenScopeForTest`).
   */
  widenScopeForTest(): void {
    if (process.env.VITEST !== 'true') throw new Error('widenScopeForTest is for tests only');
    this.wide = true;
  }

  /** What a question about this company may see: its scope, or 404 when it keeps no books here. */
  scopeOf(companyId: string): CompanyScope {
    const engine = this.engineOf(companyId);
    const scope = companyScope(this.store, companyId, engine);
    if (!scope) throw new StoreError('No such company with books kept here.', 404);
    return this.wide ? { company: this.store.company(companyId)!, src: this.store, engine } : scope;
  }

  /** A company's conversations on the list (not hidden), newest first: never another's. */
  list(companyId: string): CompanyAskListResponse['conversations'] {
    return [...this.conversations.values()]
      .filter((c) => c.companyId === companyId && !c.hidden)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => {
        const answered = c.turns.findLast((t) => t.answer);
        return { id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, turns: c.turns.length, status: c.turns.at(-1)?.status ?? 'answered', ...(answered?.answer ? { lastAnswer: answered.answer.answer.slice(0, 300) } : {}) };
      });
  }

  /** A conversation, through its own company: asked for through another, there is none. */
  get(companyId: string, id: string): CompanyAskConversation {
    const c = this.conversations.get(id);
    if (!c || c.companyId !== companyId) throw new StoreError('No such conversation.', 404);
    return c;
  }

  busy(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  /** The model Settings → Models gives questions about a company, or the one asked for by its id among those that can answer. */
  async resolveModel(id?: string): Promise<{ model: AskModel; choice: TaskChoice | null }> {
    const settings = this.store.settings;
    if (id !== undefined) {
      const pick = (await this.models.registry.askPresets(settings)).find((p) => p.id === id);
      if (!pick) throw new StoreError('Unknown model.', 400);
      return { model: { id: pick.id, engine: pick.engine, model: pick.model, ...(pick.thinking !== undefined ? { thinking: pick.thinking } : {}), ...(pick.effort ? { effort: pick.effort } : {}) }, choice: null };
    }
    const choice = resolveTask('company-ask', settings.models.tasks, await this.models.registry.summaries());
    return { model: modelOf(choice), choice };
  }

  async start(companyId: string, input: { question: string; model?: string | undefined }): Promise<CompanyAskConversation> {
    const scope = this.scopeOf(companyId);
    const now = nowISO();
    const c: CompanyAskConversation = { id: `cconv_${Date.now().toString(36)}${randomHex(3)}`, companyId, title: input.question.trim().slice(0, 120), createdAt: now, updatedAt: now, context: companyOpening(scope, today()), turns: [] };
    return this.add(c, input);
  }

  /** A follow-up: it waits for any question being answered. */
  async ask(companyId: string, conversationId: string, input: { question: string; model?: string | undefined }): Promise<CompanyAskConversation> {
    this.scopeOf(companyId);
    return this.add(this.get(companyId, conversationId), input);
  }

  private async add(c: CompanyAskConversation, input: { question: string; model?: string | undefined }): Promise<CompanyAskConversation> {
    const question = input.question.trim();
    if (question.length < 3) throw new StoreError('Ask a question.', 400);
    const { model } = await this.resolveModel(input.model);
    this.models.assertAuthorized(model.engine, 'company-ask', this.store.settings);
    const requestId = currentRequestId();
    const turn: AskTurn = { id: `turn_${Date.now().toString(36)}${randomHex(2)}`, question: question.slice(0, 2000), askedAt: nowISO(), model, defaults: {}, status: 'queued', steps: [], sessions: [], promptVersion: COMPANY_ASK_PROMPT_VERSION, askedBy: currentActor(), ...(requestId ? { requestId } : {}) };
    this.conversations.set(c.id, c);
    c.turns.push(turn);
    c.updatedAt = turn.askedAt;
    delete c.hidden;
    await this.save(c);
    this.queue.push({ conversation: c, turnId: turn.id });
    this.changed(c, turn);
    this.pump();
    return c;
  }

  /** Stop the question being answered, or take back one waiting (`turnId`). */
  async cancel(companyId: string, conversationId: string, turnId?: string, actor: AuditActor = currentActor()): Promise<CompanyAskConversation> {
    const c = this.get(companyId, conversationId);
    const running = this.running?.conversation === c && (!turnId || this.running.turnId === turnId) ? this.running : undefined;
    if (running) {
      c.turns.find((x) => x.id === running.turnId)!.stoppedBy = actorName(actor);
      if (running.session) this.sessions.cancel(running.session.id, actor);
      running.abort.abort(new Error(`Stopped by ${actorName(actor)}`));
      return c;
    }
    const t = c.turns.find((x) => x.id === turnId && x.status === 'queued');
    if (!t) throw new StoreError('Nothing to stop: that question is not waiting or being answered.', 409);
    this.queue = this.queue.filter((q) => q.turnId !== t.id);
    Object.assign(t, { status: 'cancelled', stoppedBy: actorName(actor), finishedAt: nowISO() });
    await this.save(c);
    this.changed(c, t);
    return c;
  }

  /** Take a conversation off the company's list: kept until retention removes it. */
  async hide(companyId: string, conversationId: string, actor: AuditActor = currentActor()): Promise<void> {
    const c = this.get(companyId, conversationId);
    if (this.running?.conversation === c) await this.cancel(companyId, conversationId, undefined, actor);
    for (const t of c.turns.filter((x) => x.status === 'queued')) await this.cancel(companyId, conversationId, t.id, actor);
    c.hidden = { at: nowISO(), by: actorName(actor) };
    await this.save(c);
    this.changed(c);
  }

  /** Conversations past the retention period go, as Ask's do (their transcripts go with the sessions'). */
  async sweep(now = Date.now()): Promise<number> {
    const cutoff = now - this.sessions.limits.days * 86_400_000;
    let removed = 0;
    for (const c of [...this.conversations.values()]) {
      if (Date.parse(c.updatedAt) >= cutoff || c.turns.some((t) => t.status === 'running' || t.status === 'queued')) continue;
      this.conversations.delete(c.id);
      await rm(this.fileOf(c), { force: true });
      removed++;
    }
    return removed;
  }

  private fileOf(c: CompanyAskConversation): string {
    return path.join(this.dir, c.companyId, `${c.id}.json`);
  }
  private async save(c: CompanyAskConversation): Promise<void> {
    mkdirSync(path.join(this.dir, c.companyId), { recursive: true, mode: 0o700 });
    await atomicWrite(this.fileOf(c), JSON.stringify({ ...c, turns: c.turns.map(({ live: _live, ...t }) => t) }, null, 1), 0o600);
  }
  private changed(c: CompanyAskConversation, t?: AskTurn): void {
    this.emit('update', { companyId: c.companyId, id: c.id, ...(t ? { turnId: t.id, status: t.status } : {}) });
  }

  private pump(): void {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    const { conversation: c } = next;
    const t = c.turns.find((x) => x.id === next.turnId);
    if (!t || t.status !== 'queued') return this.pump();
    const abort = new AbortController();
    this.running = { conversation: c, turnId: t.id, abort };
    void this.answer(c, t, abort.signal).finally(() => {
      this.running = undefined;
      this.pump();
    });
  }

  private async answer(c: CompanyAskConversation, t: AskTurn, signal: AbortSignal): Promise<void> {
    t.status = 'running';
    t.startedAt = nowISO();
    await this.save(c);
    this.changed(c, t);
    let end: Pick<AskTurn, 'status' | 'error'>;
    try {
      await this.runOrStandIn(c, t, signal);
      end = { status: 'answered' };
    } catch (err) {
      const stopped = signal.aborted || err instanceof SessionStopped;
      end = { status: stopped ? 'cancelled' : 'failed', error: stopped ? `Stopped${t.stoppedBy ? ` by ${t.stoppedBy}` : ''}.` : (err as Error).message.slice(0, 1000) };
    }
    // Written before anyone is told: a turn seen as finished is finished in its file too, however soon the app stops.
    const finished = { ...end, finishedAt: nowISO() };
    const kept = { ...c, updatedAt: finished.finishedAt, turns: c.turns.map((x) => (x === t ? { ...t, ...finished } : x)) };
    await this.save(kept).catch((err: Error) => console.warn(`[company-ask] ${c.id} could not be saved: ${err.message}`));
    Object.assign(t, finished);
    c.updatedAt = finished.finishedAt;
    this.changed(c, t);
  }

  /** The turn on its own model; when that cannot do it, on the fallback chosen for this task in Settings, if there is one and it may see this. */
  private async runOrStandIn(c: CompanyAskConversation, t: AskTurn, signal: AbortSignal): Promise<void> {
    // The fallback as it is before the turn begins, and only for the model Settings gives the task.
    const summaries = await this.models.registry.summaries();
    const choice = resolveTask('company-ask', this.store.settings.models.tasks, summaries);
    const fb = t.model.engine === choice.engine && t.model.model === choice.model ? fallbackChoiceOf('company-ask', choice, this.store.settings, summaries) : null;
    try {
      await this.run(c, t, t.model, signal);
    } catch (err) {
      const provider = fb ? this.models.registry.get(fb.engine) : undefined;
      const mayStandIn = fb && provider && fb.engine !== t.model.engine && isFallbackEligibleError(err, signal) && (await this.models.registry.statusOf(fb.engine)).available && isDestinationApproved(provider.meta, this.store.settings);
      if (!mayStandIn) throw err;
      t.fellBack = (err as Error).message;
      t.steps = [];
      await this.run(c, t, modelOf(fb), signal, { fallbackOf: t.sessions.at(-1), fallbackReason: t.fellBack }, fallbackStands('company-ask', choice, fb, () => this.store.settings, summaries));
    }
  }

  /** The messages before this turn's: earlier turns of this conversation, whole while they fit, else their questions and answers. */
  private history(c: CompanyAskConversation, t: AskTurn): { role: 'user' | 'assistant'; content: string }[] {
    const earlier = c.turns.slice(0, c.turns.indexOf(t)).filter((x) => x.status === 'answered' && x.answer);
    const messages = (whole: boolean) =>
      earlier.flatMap((x, i) => [
        { role: 'user' as const, content: i === 0 ? `${c.context}\n\n${questionText(x.question)}` : questionText(x.question) },
        ...(whole ? x.steps.flatMap((s) => [{ role: 'assistant' as const, content: s.said }, { role: 'user' as const, content: s.resultText }]) : []),
        { role: 'assistant' as const, content: JSON.stringify({ step: 'answer', why: 'Answered', answer: x.answer!.answer, figures: x.answer!.figures.map((f) => ({ label: f.label, value: f.value, step: whole ? f.step : null })) }) },
      ]);
    const all = messages(true);
    return all.reduce((n, m) => n + m.content.length, 0) > HISTORY_CHARS ? messages(false) : all;
  }

  /** One turn on one engine, as a session of its own: steps until it answers, or the tool calls run out. */
  private async run(c: CompanyAskConversation, t: AskTurn, model: AskModel, signal: AbortSignal, fallback?: { fallbackOf?: string | undefined; fallbackReason: string }, stillAllowed?: () => void): Promise<void> {
    const maxCalls = this.store.settings.ask.maxToolCalls;
    const provider = this.models.registry.get(model.engine);
    if (!provider) throw new Error(`Model provider "${model.engine}" is not configured here.`);
    if (provider.meta.locality !== 'local' && !(await this.models.registry.statusOf(model.engine)).available) throw new ProviderUnavailableError(`${provider.meta.label} is not available here: ask another model instead.`);
    const history = this.history(c, t);
    const name = this.store.company(c.companyId)?.name ?? c.companyId;
    const session = await this.sessions.start({
      kind: 'ask',
      // The company, never the question: the list of sessions is of everything the app ran.
      title: `A question about ${name}`,
      companyId: c.companyId,
      conversationId: c.id,
      turnId: t.id,
      engine: model.engine,
      model: model.model,
      ...(provider.meta.capabilities.reasoning === 'toggle' ? { thinking: Boolean(model.thinking) } : provider.meta.capabilities.reasoning === 'none' ? {} : { effort: model.effort ?? 'high' }),
      promptVersion: COMPANY_ASK_PROMPT_VERSION,
      tools: [...COMPANY_ASK_TOOLS],
      privacy: 'personal',
      startedBy: { actor: t.askedBy ?? currentActor(), reason: 'You asked a question about a company' },
      ...(t.requestId ? { requestId: t.requestId } : {}),
      ...(fallback?.fallbackOf ? { fallbackOf: fallback.fallbackOf } : {}),
      ...(fallback ? { fallbackReason: fallback.fallbackReason } : {}),
    });
    t.sessions.push(session.id);
    this.running!.session = session;
    await this.save(c);
    const def = TASKS['company-ask'];
    // An empty directory: the model is given no tools and no files, only what the steps found.
    const scratchDir = path.join(this.config.workDir, 'agent', 'company-ask');
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    // The scope is made for the one company the conversation is about, afresh for each call, so it reads the books as they are.
    const tools: HostTool[] = COMPANY_ASK_TOOLS.map((tool) => ({
      name: tool,
      description: COMPANY_TOOL_HELP[tool],
      argsSchema: companyToolArgs(tool),
      run: (args, at) => {
        const r = runCompanyTool(this.scopeOf(c.companyId), tool, args, today());
        at.describe({ summary: r.summary, href: r.href });
        return r.result;
      },
    }));
    await session.run(async (sink: TranscriptSink) => {
      const ran = await this.models.runWithTools(
        {
          providerId: model.engine,
          model: model.model,
          task: 'company-ask',
          systemPrompt: companySystemPrompt(maxCalls),
          history,
          prompt: history.length ? questionText(t.question) : `${c.context}\n\n${questionText(t.question)}`,
          scratchDir,
          thinking: Boolean(model.thinking),
          effort: (model.effort as 'high' | undefined) ?? 'high',
          maxTokens: def.maxTokens,
          priority: def.priority,
          runMinutes: def.runMinutes,
          waitUpToMs: TIMEOUT_MS,
          timeoutMs: TIMEOUT_MS,
          signal,
          transcript: sink,
        },
        {
          tools,
          settings: () => this.store.settings,
          stillAllowed,
          answer: { properties: ANSWER_FIELDS },
          firstStep: 'call',
          maxSteps: maxCalls,
          maxResultChars: RESULT_CHARS,
          maxTotalChars: maxCalls * RESULT_CHARS,
          answerNow: (calls) => `You have made ${calls} tool calls, the most for one question: answer now from what you have.`,
          onStep: async (e) => {
            if (e.type !== 'called') return;
            t.steps.push(e.step);
            await this.save(c);
            this.changed(c, t);
          },
        },
      );
      const turns = c.turns.slice(0, c.turns.indexOf(t) + 1);
      t.answer = answerOf(ran.answer, t.steps, { questions: turns.map((x) => x.question), earlier: turns.slice(0, -1).filter((x) => x.status === 'answered').flatMap((x) => x.steps) });
      sink.write({ type: 'finance.answer', answer: t.answer });
    }, signal);
  }
}

/** A task's model as a turn keeps it. */
const modelOf = (c: TaskChoice): AskModel => ({ id: `${c.engine}:${c.model}`, engine: c.engine, model: c.model, thinking: c.thinking, effort: c.effort });
