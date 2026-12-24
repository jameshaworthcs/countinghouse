// The app's own tool loop: a model with structured output but no tools of its own (the local model
// service, an OpenAI-compatible or Anthropic API, an ACP agent with its tools off, the claude CLI)
// works step by step, each step one structured answer that either calls one of the app's tools or gives
// the final answer (docs/ARCHITECTURE.md, "The app's own tool loop"). The app runs the tool on its own
// data and gives back the result, whole or cut to size. Ask, the month in review and insights after
// imports run on it (`ModelRuntime.runWithTools`).
//
// What keeps it safe, for every caller:
// - The model never gets a tool: each call is made with `tools: []`, and what it asks for is only a
//   name and arguments this loop looks up in a fixed list. A task may use only the tools written down
//   for it here (`HOST_TOOLS`), each of them read-only and none reaching out of this machine; any other
//   is refused before anything is sent (`checkHostTools`).
// - Every step is authorised again, with the settings as they are at that moment, before anything is
//   sent (the `call` the runtime passes in): consent taken back mid-run stops the next step.
// - It ends: at most `maxSteps` tool calls, then an answer; each result at most `maxResultChars`, all
//   of them at most `maxTotalChars`.

import { z } from 'zod';
import type { InferenceProvenance } from '../../shared/schema';
import type { TaskKind } from '../../shared/tasks';
import { fitResult } from '../ask-figures';
import { nowISO } from '../fsutil';
import { stopSignal, type TranscriptSink } from '../sessions';
import { ProviderFailedError, type UnifiedModelRequest, type UnifiedModelResult } from './types';

export interface HostToolContext {
  /** The step this call is (1, 2, 3…). */
  step: number;
  /** The most characters of result the model will be given back. */
  maxChars: number;
  signal?: AbortSignal | undefined;
  /** What the page and the transcript say of the call: one line, and where the owner can check it. */
  describe(info: { summary?: string; href?: string }): void;
}

export interface HostTool {
  name: string;
  /** What it does and takes, for the model: "read_section(path): …". */
  description: string;
  /** Flat JSON Schema object of the arguments it takes. */
  argsSchema: Record<string, unknown>;
  /** Its result, or a promise of it: whatever JSON the model is to read. */
  run(args: Record<string, unknown>, ctx: HostToolContext): unknown;
}

/** What is wrong with a call, for the model to put right: it is told, and goes on. Any other error ends the run. */
export class HostToolError extends Error {}

/** One tool call the model made, and what it was given back. */
export interface HostToolStep {
  n: number;
  at: string;
  /** What it was looking for, in its words. */
  why: string;
  tool: string;
  /** The arguments it gave (those not used left out). */
  args: Record<string, unknown>;
  summary?: string;
  error?: string;
  href?: string;
  ms: number;
  /** The step as the model wrote it, and the text it was given for it. */
  said: string;
  resultText: string;
}

export type ToolLoopEvent =
  /** About to ask the model for its next step. */
  | { type: 'asking'; calls: number; answerOnly: boolean }
  /** It called a tool, which is about to run. */
  | { type: 'calling'; why: string; tool: string | null }
  | { type: 'called'; step: HostToolStep };

export interface ToolLoopOptions {
  tools: HostTool[];
  /** The most tool calls: after them the model must answer. */
  maxSteps: number;
  /** One result's most characters, cut by whole entries of its longest lists. */
  maxResultChars: number;
  /** All results together: past it the model must answer. */
  maxTotalChars: number;
  /** 'call': the first step must be a call, so it looks before it answers. */
  firstStep?: 'call' | 'any';
  /** The final answer's fields in the step's schema, beside step, why, tool and args; each must allow null. By default one, `output`, of the request's own schema (null in a call). */
  answer?: { properties: Record<string, unknown> };
  /** What is wrong with a final answer (its step), or null: the model is told once and answers again. */
  checkAnswer?: (step: Record<string, unknown>) => string | null;
  /** What the model is told when it may make no more calls. */
  answerNow?: (calls: number) => string;
  /** Where each call and its result go, beside the model's own events (default: the request's transcript). */
  session?: TranscriptSink | undefined;
  onStep?: (event: ToolLoopEvent) => void | Promise<void>;
  /** Called after each step the model answered, before its tool runs: its cost, for a budget that must count a run that fails later. */
  onResult?: (result: UnifiedModelResult) => void;
  /** The most time the model may take over all steps together, on top of the request's `timeoutMs` for each. */
  totalMs?: number;
}

export interface ToolLoopResult {
  /** The last step, as the model gave it: its answer's fields are in it. */
  answer: Record<string, unknown>;
  steps: HostToolStep[];
  /** Model calls made. */
  turns: number;
  engine: string;
  model: string;
  agentVersion?: string;
  inference?: InferenceProvenance;
  /** Of all the steps together; none when no step said. */
  costUsd?: number;
  usage?: NonNullable<UnifiedModelResult['usage']>;
  durationMs: number;
}

// ─── The tools allowed ───────────────────────────────────────────────────────────────────────────

/**
 * The app's own tools each task may use, by name: all there are. Each reads the owner's data on this
 * machine and does nothing else. A new one is added here on purpose, by someone who has looked at what it
 * can reach: a tool made elsewhere and passed in runs nowhere until then.
 */
export const HOST_TOOLS: Partial<Record<TaskKind, readonly string[]>> = {
  ask: ['find_transactions', 'spending_by', 'compare', 'trips', 'month', 'balances', 'coverage', 'sum', 'set_aside', 'investments', 'tax_year', 'self_assessment', 'pay', 'projection', 'commitments', 'plans'],
  // One company's books, through its own scope (company-ask-tools.ts): none of Ask's tools, and Ask has none of these.
  'company-ask': ['company_summary', 'company_ledger', 'company_vat', 'company_ct', 'company_accounts', 'company_director_loan', 'company_transactions'],
  'monthly-review': ['list_files', 'read_section', 'search_payments'],
  'insights-after-import': ['list_files', 'read_section'],
};

/** A word in a tool's name that says it reaches out of this machine: refused even were it written down above. */
const REACHES_OUT = /^(?:web\w*|\w*fetch\w*|\w*https?\w*|\w*urls?|browse\w*|curl|wget|internet|online|download\w*|upload\w*|google|bing|crawl\w*|scrape\w*)$/;

/**
 * Refuse, before anything is sent, tools the task may not use: any not in its list above, two of a name,
 * and, whatever the list says, one that reaches the web by its name (`web_search`, `WebFetch`, `fetch`…).
 * The app has no web tool to give: research runs on a provider with its own.
 */
export function checkHostTools(tools: readonly Pick<HostTool, 'name'>[], task: TaskKind): void {
  if (!tools.length) throw new Error('The tool loop needs at least one tool.');
  const allowed = HOST_TOOLS[task] ?? [];
  const seen = new Set<string>();
  for (const { name } of tools) {
    const words = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
      .split(/[^a-z0-9]+/);
    if (words.some((w) => REACHES_OUT.test(w))) throw new Error(`"${name}" is a web tool: the app's own tools never reach the web.`);
    if (!allowed.includes(name)) throw new Error(`"${name}" is not one of the app's tools for this task (${allowed.join(', ') || 'it has none'}).`);
    if (seen.has(name)) throw new Error(`Two tools are called ${name}.`);
    seen.add(name);
  }
}

// ─── A step's schema ─────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const propertiesOf = (schema: Json): Record<string, Json> => (schema.properties ?? {}) as Record<string, Json>;

/** A property that may also be null: a strict schema has every field, null when it is not used. */
function orNull(schema: Json): Json {
  const type = schema.type;
  if (type === undefined) {
    const any = schema.anyOf;
    if (Array.isArray(any)) return any.some((x) => (x as Json).type === 'null') ? schema : { ...schema, anyOf: [...(any as Json[]), { type: 'null' }] };
    return { anyOf: [schema, { type: 'null' }] };
  }
  const types = Array.isArray(type) ? (type as string[]) : [type as string];
  if (types.includes('null')) return schema;
  // An object's or a list's own rules stay its own: a grammar takes null beside it, not inside it.
  if (types.includes('object') || types.includes('array')) return { anyOf: [schema, { type: 'null' }] };
  return { ...schema, type: [...types, 'null'], ...(Array.isArray(schema.enum) ? { enum: [...(schema.enum as unknown[]), null] } : {}) };
}

/** Every tool's arguments as one flat object, each null when not used: the step's schema stays flat for a local model's grammar. */
export function argsSchemaOf(tools: readonly HostTool[]): Json {
  // Tools that share one description of their arguments (Ask's) give it as it is.
  const first = tools[0]!.argsSchema;
  if (tools.every((t) => t.argsSchema === first) && Array.isArray(first.required) && Object.keys(propertiesOf(first)).length === first.required.length) return first;
  const properties: Record<string, Json> = {};
  for (const t of tools) {
    for (const [k, v] of Object.entries(propertiesOf(t.argsSchema))) {
      const p = orNull(v);
      if (properties[k] && JSON.stringify(properties[k]) !== JSON.stringify(p)) throw new Error(`Two tools take different arguments called ${k}.`);
      properties[k] = p;
    }
  }
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

/** One step's schema: a call or an answer (`only`: one of them), with every field there, null when not used. */
export function stepSchemaOf(tools: readonly HostTool[], answer: { properties: Record<string, unknown> }, only?: 'call' | 'answer'): Json {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['step', 'why', 'tool', 'args', ...Object.keys(answer.properties)],
    properties: {
      step: { type: 'string', enum: only ? [only] : ['call', 'answer'] },
      why: { type: 'string' },
      tool: { type: ['string', 'null'], enum: [...tools.map((t) => t.name), null] },
      args: argsSchemaOf(tools),
      ...answer.properties,
    },
  };
}

/** How the steps work, for a task whose own prompt does not say (a job's): put after its system prompt. */
export function toolLoopInstructions(tools: readonly HostTool[], maxSteps: number): string {
  return `You cannot open files yourself. You work one step at a time, and the app runs its own tools for you. Each step is either:
- step "call": one tool, its args (every arg you do not use is null), and in why a few words on what you are looking for; output is null. The app answers with the result.
- step "answer": your whole answer, in output (tool null, and every arg null).

Tools:
${tools.map((t) => `- ${t.description}`).join('\n')}

Look before you answer: your first step is a call. At most ${maxSteps} calls, so read what you need first; then answer from what you have. A result that says it was cut lists only part: ask for the part you need.`;
}

const StepHead = z.looseObject({
  step: z.enum(['call', 'answer']),
  why: z.string().default(''),
  tool: z.string().nullable().default(null),
  args: z.record(z.string(), z.unknown()).nullable().default(null),
});

const used = (args: Json | null): Json => Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length)));

/** Too little room left for a result to say anything. */
const LEAST_CHARS = 400;

/** The result as the model reads it, whole or cut by whole entries; an error when even that is too long. */
function fitted(result: unknown, max: number): string {
  const text = fitResult(result === undefined ? null : result, max);
  if (text.length > max) throw new HostToolError(`The result is ${text.length.toLocaleString('en-GB')} characters, and at most ${max.toLocaleString('en-GB')} can be given: ask for a smaller part of it.`);
  return text;
}

// ─── The loop ────────────────────────────────────────────────────────────────────────────────────

/**
 * Run it. `call` makes one model call, authorising it first (`ModelRuntime.run`); nothing else in here
 * sends anything. `shutdown` ends it with the server.
 */
export async function runToolLoop(req: UnifiedModelRequest, opts: ToolLoopOptions, call: (req: UnifiedModelRequest) => Promise<UnifiedModelResult>, shutdown?: AbortSignal): Promise<ToolLoopResult> {
  checkHostTools(opts.tools, req.task);
  if (req.tools?.length) throw new Error('The tool loop gives a model no tools of its own.');
  if (!(opts.maxSteps >= 1) || !(opts.maxResultChars >= 1) || !(opts.maxTotalChars >= 1)) throw new Error('The tool loop needs its limits.');
  const output = req.schema?.schema ?? { type: 'object' };
  const answerIn = (only?: 'call' | 'answer') => opts.answer ?? { properties: { output: only === 'answer' ? output : only === 'call' ? { type: 'null' } : orNull(output) } };
  const sink = opts.session ?? req.transcript;
  const own = stopSignal(req.signal, sink);
  const signal = own && shutdown ? AbortSignal.any([own, shutdown]) : (own ?? shutdown);
  const tools = new Map(opts.tools.map((t) => [t.name, t]));
  const everyArg = new Set(opts.tools.flatMap((t) => Object.keys(propertiesOf(t.argsSchema))));
  const steps: HostToolStep[] = [];
  const mine: NonNullable<UnifiedModelRequest['history']> = [];
  const total: { costUsd?: number; usage?: ToolLoopResult['usage']; durationMs: number; turns: number } = { durationMs: 0, turns: 0 };
  let next = req.prompt;
  let given = 0;
  let lastCall = '';
  let corrected = false;

  for (;;) {
    if (signal?.aborted) throw new Error('Cancelled');
    if (opts.totalMs !== undefined && total.durationMs >= opts.totalMs) throw new ProviderFailedError(`It did not answer within ${Math.round(opts.totalMs / 60_000)} minutes (${steps.length} tool calls).`);
    const calls = steps.length;
    const room = Math.min(opts.maxResultChars, opts.maxTotalChars - given);
    const answerOnly = corrected || calls >= opts.maxSteps || (calls > 0 && room < Math.min(LEAST_CHARS, opts.maxResultChars));
    const now = opts.answerNow?.(calls) ?? `You have made ${calls} tool calls and read as much as one run allows: answer now from what you have.`;
    const prompt = answerOnly && !corrected ? `${next}\n\n${now}` : next;
    await opts.onStep?.({ type: 'asking', calls, answerOnly });
    const only = answerOnly ? 'answer' : calls === 0 && opts.firstStep === 'call' ? 'call' : undefined;
    const schema = stepSchemaOf(opts.tools, answerIn(only), only);
    const history = [...(req.history ?? []), ...mine];
    const res = await call({
      ...req,
      tools: [],
      history,
      prompt,
      schema: { name: 'step', schema },
      transcript: sink,
      ...(opts.totalMs !== undefined ? { timeoutMs: Math.min(req.timeoutMs ?? opts.totalMs, Math.max(1000, opts.totalMs - total.durationMs)) } : {}),
      describe: { model: req.model, ...(history.length ? {} : { systemPrompt: req.systemPrompt }), prompt, schema },
    });
    total.turns++;
    total.durationMs += res.durationMs;
    if (res.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + res.costUsd;
    for (const [k, v] of Object.entries(res.usage ?? {})) if (typeof v === 'number') total.usage = { ...total.usage, [k]: (total.usage?.[k as keyof typeof total.usage] ?? 0) + v };
    opts.onResult?.(res);
    // Stopped while it answered: nothing it asked for is run.
    if (signal?.aborted) throw new Error('Cancelled');

    const said = res.text || JSON.stringify(res.output);
    mine.push({ role: 'user', content: prompt }, { role: 'assistant', content: said });
    const parsed = StepHead.safeParse(res.output);
    if (!parsed.success) throw new ProviderFailedError(`Its step was not in the form asked for: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'step'}: ${i.message}`).join('; ').slice(0, 400)}`);
    const step = parsed.data;
    if (step.step === 'answer' || answerOnly) {
      const wrong = opts.checkAnswer?.(step) ?? null;
      if (wrong !== null) {
        if (corrected) throw new ProviderFailedError(`Its answer was not in the form asked for: ${wrong.slice(0, 400)}`);
        corrected = true;
        next = `Your answer was not in the form asked for: ${wrong.slice(0, 1500)}\nGive the whole answer again, corrected: step "answer", with every field.`;
        continue;
      }
      return {
        answer: step,
        steps,
        turns: total.turns,
        engine: res.engine,
        model: res.model,
        ...(res.agentVersion ? { agentVersion: res.agentVersion } : {}),
        ...(res.inference ? { inference: res.inference } : {}),
        ...(total.costUsd !== undefined ? { costUsd: total.costUsd } : {}),
        ...(total.usage ? { usage: total.usage } : {}),
        durationMs: total.durationMs,
      };
    }

    const n = calls + 1;
    const started = Date.now();
    const key = JSON.stringify([step.tool, step.args]);
    await opts.onStep?.({ type: 'calling', why: step.why, tool: step.tool });
    const s: HostToolStep = { n, at: nowISO(), why: step.why.slice(0, 300), tool: step.tool ?? '(none)', args: used(step.args), ms: 0, said, resultText: '' };
    try {
      const tool = step.tool ? tools.get(step.tool) : undefined;
      if (!tool) throw new HostToolError(`Choose one of the tools: ${[...tools.keys()].join(', ')}.`);
      if (key === lastCall) throw new HostToolError('You made this same call in the step before: use its result, or change the call.');
      // Every tool's arguments are in one flat object: another tool's, given here, is a slip worth telling.
      const takes = Object.keys(propertiesOf(tool.argsSchema));
      const extra = Object.entries(s.args).flatMap(([k, v]) => (everyArg.has(k) && !takes.includes(k) && v !== '' ? [k] : []));
      if (extra.length) throw new HostToolError(`${tool.name} takes ${takes.join(', ') || 'no arguments'}, not ${extra.join(', ')}.`);
      const info: { summary?: string; href?: string } = {};
      const result = await tool.run(step.args ?? {}, { step: n, maxChars: room, signal, describe: (i) => Object.assign(info, i) });
      const text = fitted(result, room);
      given += text.length;
      s.resultText = `Result of step ${n} (${tool.name}):\n${text}`;
      Object.assign(s, info);
    } catch (err) {
      if (!(err instanceof HostToolError) && !(err instanceof z.ZodError)) throw err;
      s.error = err.message.slice(0, opts.maxResultChars);
      s.resultText = `Step ${n} (${step.tool ?? 'no tool'}) failed: ${s.error}`;
      given += s.error.length;
    }
    lastCall = key;
    s.ms = Date.now() - started;
    steps.push(s);
    sink?.write({ type: 'finance.tool', step: n, tool: s.tool, why: s.why, args: s.args, ...(s.summary ? { summary: s.summary } : {}), ...(s.error ? { error: s.error } : {}), ...(s.href ? { href: s.href } : {}), ms: s.ms, result: s.resultText });
    await opts.onStep?.({ type: 'called', step: s });
    next = s.resultText;
  }
}
