// The app's own tool loop (src/server/models/tool-loop.ts) and the tools a job gets from it
// (src/server/agents/host-tools.ts): what it refuses, what stops it, and the month in review and
// insights after imports run end to end on each kind of provider, over a stubbed network and a fake ACP
// agent. Nothing here calls a model; every name and amount is invented.

import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDemo, type Demo } from '../eval/demo';
import { callStep, jsonOf, outputStep, resultsIn, resultsOf, scripted, scriptedMeta, type ScriptedProvider } from '../eval/scripted';
import { buildMonthDigest } from '../src/server/agents/digest';
import { jobHostTools, readDeclared } from '../src/server/agents/host-tools';
import { JobRunner, type JobRecord } from '../src/server/agents/jobs';
import { JOB_DEFS } from '../src/server/agents/kinds';
import { AskService } from '../src/server/ask';
import { ASK_TOOLS } from '../src/server/ask-tools';
import { AcpProvider } from '../src/server/models/drivers/acp';
import { AnthropicApiProvider } from '../src/server/models/drivers/anthropic';
import { LocalInferenceProvider } from '../src/server/models/drivers/inference';
import { OpenAiCompatProvider } from '../src/server/models/drivers/openai-compat';
import { ModelRegistry } from '../src/server/models/registry';
import { isFallbackEligibleError, ModelRuntime } from '../src/server/models/runtime';
import { argsSchemaOf, checkHostTools, HOST_TOOLS, HostToolError, type HostTool, type ToolLoopOptions } from '../src/server/models/tool-loop';
import { DestinationNotApprovedError, NoLongerChosenError, ProviderFailedError, ProviderUnavailableError, type ModelProvider } from '../src/server/models/types';
import { ProposalService } from '../src/server/proposals';
import { SessionLog, type TranscriptSink } from '../src/server/sessions';
import type { Settings } from '../src/shared/schema';
import { providerFitsTask, resolveTask, TASK_KINDS, TASKS, type TaskKind } from '../src/shared/tasks';

type Models = Pick<Settings, 'models'>;
const allow = (...destinations: string[]): Models => ({ models: { tasks: {}, allowedDestinations: destinations } });

// Named as the app's own are, since no other name may run (HOST_TOOLS): what they do here is the test's.
const echo: HostTool = {
  name: 'read_section',
  description: 'read_section(say): gives it back.',
  argsSchema: { type: 'object', additionalProperties: false, required: ['say'], properties: { say: { type: 'string' } } },
  run: (args, ctx) => {
    ctx.describe({ summary: 'Echoed' });
    return { said: args.say };
  },
};
const rows: HostTool = { name: 'search_payments', description: 'search_payments(): many rows.', argsSchema: { type: 'object', additionalProperties: false, required: [], properties: {} }, run: () => ({ count: 500, list: Array.from({ length: 500 }, (_, i) => ({ n: i })) }) };

const LIMITS = { maxSteps: 4, maxResultChars: 2000, maxTotalChars: 8000 };
const request = (providerId: string, transcript?: TranscriptSink) => ({ providerId, model: 'script', task: 'monthly-review' as const, systemPrompt: 'System', prompt: 'Look, then answer.', schema: { name: 'output', schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } } }, ...(transcript ? { transcript } : {}) });
const runtime = (...providers: ModelProvider[]) => new ModelRuntime(new ModelRegistry(providers));
const loop = (p: ModelProvider, o: Partial<ToolLoopOptions> & { settings?: () => Models; stillAllowed?: () => void } = {}, transcript?: TranscriptSink) => runtime(p).runWithTools(request(p.meta.id, transcript), { tools: [echo, rows], settings: () => allow(), ...LIMITS, ...o });
const text = (list: { content: string }[]) => list.map((m) => m.content).join('\n');

describe('the loop', () => {
  it('runs the tool a step names, gives back its result, and returns the answer; the model never gets a tool', async () => {
    const events: Record<string, unknown>[] = [];
    const p = scripted(scriptedMeta(), (_req, n) => (n === 1 ? callStep('read_section', { say: 'hello' }, 'Try it') : outputStep({ ok: true })), { costUsd: 0.02, usage: { inputTokens: 10, outputTokens: 5 } });
    const r = await loop(p, { firstStep: 'call' }, { write: (e) => void events.push(e) });
    expect(r).toMatchObject({ answer: { output: { ok: true } }, turns: 2, costUsd: 0.04, usage: { inputTokens: 20, outputTokens: 10 } });
    expect(r.steps).toMatchObject([{ n: 1, tool: 'read_section', args: { say: 'hello' }, why: 'Try it', summary: 'Echoed', resultText: 'Result of step 1 (read_section):\n{"said":"hello"}' }]);
    expect(p.seen.map((x) => x.tools)).toEqual([[], []]);
    expect(p.seen.map((x) => x.privacy)).toEqual(['personal', 'personal']);
    expect(p.seen[1]!.prompt).toBe('Result of step 1 (read_section):\n{"said":"hello"}');
    expect(p.seen[1]!.history).toHaveLength(2);
    // The first step can only be a call; after that, either.
    const steps = p.seen.map((x) => (x.schema!.schema.properties as { step: { enum: string[] }; tool: { enum: unknown[] } }).step.enum);
    expect(steps).toEqual([['call'], ['call', 'answer']]);
    // Each call and its result are in the transcript as Ask's are.
    expect(events).toEqual([{ type: 'finance.tool', step: 1, tool: 'read_section', why: 'Try it', args: { say: 'hello' }, summary: 'Echoed', ms: expect.any(Number) as number, result: 'Result of step 1 (read_section):\n{"said":"hello"}' }]);
  });

  it('refuses a tool that reaches the web, by any spelling, before anything is sent', async () => {
    for (const name of ['web_search', 'web-search', 'web_fetch', 'web-fetch', 'WebSearch', 'WebFetch', 'fetch', 'search_web', 'search-web', 'fetch_url', 'webfetch', 'websearch', 'read_url', 'http_get', 'browse', 'browser_open', 'search_the_internet', 'google_search', 'prefetch', 'curl']) {
      const p = scripted(scriptedMeta(), () => outputStep({ ok: true }));
      await expect(loop(p, { tools: [echo, { ...echo, name }] }), name).rejects.toThrow(/web tool/);
      expect(p.seen, name).toEqual([]);
    }
    expect(() => checkHostTools([], 'monthly-review')).toThrow(/at least one/);
    expect(() => checkHostTools([{ name: 'list_files' }, { name: 'list_files' }], 'monthly-review')).toThrow(/Two tools/);
  });

  it('refuses any tool not written down for the task, whatever it is called, before anything is sent', async () => {
    for (const name of ['open_page', 'get_page', 'visit_site', 'navigate', 'call_api', 'geturl', 'openurl', 'gethttp', 'httpget', 'network_request', 'post_data', 'send_email', 'exa_search', 'wikipedia', 'remote_lookup', 'shell', 'run_command', 'exec', 'read_file', 'socket_open', 'upload_file', 'search', 'request', 'READ_SECTION', 'read_section2', 'read section', '../x', '', '__proto__', 'find_transactions']) {
      const p = scripted(scriptedMeta(), () => outputStep({ ok: true }));
      await expect(loop(p, { tools: [echo, { ...echo, name }] }), name).rejects.toThrow(/is not one of the app's tools for this task|is a web tool/);
      expect(p.seen, name).toEqual([]);
    }
    // One of another task's is not this one's: insights after imports have no payments to search.
    expect(() => checkHostTools([{ name: 'search_payments' }], 'monthly-review')).not.toThrow();
    expect(() => checkHostTools([{ name: 'search_payments' }], 'insights-after-import')).toThrow(/for this task \(list_files, read_section\)/);
    expect(() => checkHostTools([{ name: 'read_section' }], 'research')).toThrow(/it has none/);
  });

  it('the tools written down are the ones there are, and only for tasks that use them', () => {
    expect(HOST_TOOLS.ask).toEqual([...ASK_TOOLS]);
    for (const kind of ['monthly-review', 'insights-after-import'] as const) expect([...HOST_TOOLS[kind]!].sort()).toEqual(jobHostTools('/nowhere', JOB_DEFS[kind].reads!.files).map((t) => t.name).sort());
    expect(Object.keys(HOST_TOOLS).sort()).toEqual(TASK_KINDS.filter((t) => TASKS[t].hostTools).sort());
    for (const [task, names] of Object.entries(HOST_TOOLS)) expect(() => checkHostTools(names.map((name) => ({ name })), task as TaskKind), task).not.toThrow();
  });

  it('is only for a task that says it uses them, on a provider that says it can', async () => {
    const p = scripted(scriptedMeta(), () => outputStep({ ok: true }));
    for (const task of ['research', 'label-imports', 'read-document'] as const) await expect(runtime(p).runWithTools({ ...request('scripted'), task }, { tools: [echo], settings: () => allow(), ...LIMITS })).rejects.toThrow(/does not run with the app's own tools/);
    const plain = scripted(scriptedMeta({ capabilities: { hostTools: false } }), () => outputStep({ ok: true }));
    await expect(loop(plain)).rejects.toThrow(/cannot run the app's own tools/);
    await expect(loop({ ...p, meta: { ...p.meta, capabilities: { ...p.meta.capabilities, structuredOutput: false } } })).rejects.toThrow(/cannot run/);
    // A caller cannot slip a tool of the provider's own in beside them.
    await expect(runtime(p).runWithTools({ ...request('scripted'), tools: ['web-search'] } as never, { tools: [echo], settings: () => allow(), ...LIMITS })).rejects.toThrow(/no tools of its own/);
    expect([...p.seen, ...plain.seen]).toEqual([]);
  });

  it('checks consent again before every step: taken back after the first, the second is never sent', async () => {
    let settings = allow('origin:https://cloud.example');
    const cloud = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), () => {
      settings = allow();
      return callStep('read_section', { say: 'more' });
    });
    const ran = vi.fn();
    await expect(loop(cloud, { settings: () => settings, onStep: (e) => void (e.type === 'called' && ran()) })).rejects.toBeInstanceOf(DestinationNotApprovedError);
    expect(cloud.seen).toHaveLength(1);
    // What it had asked for was run here, and went nowhere.
    expect(ran).toHaveBeenCalledTimes(1);
    // Never given: not even the first is sent.
    const none = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), () => outputStep({ ok: true }));
    await expect(loop(none)).rejects.toBeInstanceOf(DestinationNotApprovedError);
    expect(none.seen).toEqual([]);
  });

  it('reads the settings after finding where the provider is, not before', async () => {
    // A name that resolved to this machine, and now does not: consent is asked of where it is now.
    const p = scripted(scriptedMeta({ id: 'box' }), () => callStep('read_section', { say: 'x' }));
    let looked = 0;
    p.resolveLocality = () => {
      if (++looked === 2) Object.assign(p.meta, { locality: 'external', destination: 'Elsewhere', destinationKey: 'origin:https://elsewhere.example' });
      return Promise.resolve();
    };
    await expect(loop(p)).rejects.toBeInstanceOf(DestinationNotApprovedError);
    expect(p.seen).toHaveLength(1);
  });

  it('stops before its next step when what it stands in for says so, and nothing stands in for that', async () => {
    let stands = true;
    const p = scripted(scriptedMeta(), () => {
      stands = false;
      return callStep('read_section', { say: 'x' });
    });
    const stillAllowed = () => {
      if (!stands) throw new NoLongerChosenError('Scripted');
    };
    const err = await loop(p, { stillAllowed }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoLongerChosenError);
    expect(isFallbackEligibleError(err)).toBe(false);
    expect(p.seen).toHaveLength(1);
  });

  it('after its last call allowed, takes only an answer', async () => {
    const p = scripted(scriptedMeta(), (_r, n) => (n <= 4 ? callStep('read_section', { say: String(n) }) : outputStep({ ok: true })));
    const r = await loop(p);
    expect(r.steps).toHaveLength(4);
    expect(p.seen).toHaveLength(5);
    expect((p.seen[4]!.schema!.schema.properties as { step: { enum: string[] } }).step.enum).toEqual(['answer']);
    expect(p.seen[4]!.prompt).toMatch(/answer now from what you have/);
    // One that goes on calling is asked for its answer once more, then failed: it cannot run on.
    const never = scripted(scriptedMeta(), (_r, n) => callStep('read_section', { say: String(n) }));
    await expect(loop(never, { checkAnswer: (s) => (s.output ? null : 'output is empty') })).rejects.toThrow(/not in the form asked for/);
    expect(never.seen).toHaveLength(6);
  });

  it('cuts a result to size by whole entries, and refuses one it cannot cut', async () => {
    const blob: HostTool = { ...rows, name: 'list_files', run: () => ({ text: 'x'.repeat(5000) }) };
    const p = scripted(scriptedMeta(), (_r, n) => (n === 1 ? callStep('search_payments') : n === 2 ? callStep('list_files') : outputStep({ ok: true })));
    const r = await loop(p, { tools: [rows, blob] });
    const [first, second] = r.steps;
    expect(first!.resultText.length).toBeLessThanOrEqual(2000 + 40);
    const got = jsonOf(first!.resultText) as { count: number; list: unknown[]; cut: { of: number }[] };
    expect([got.count, got.cut[0]!.of]).toEqual([500, 500]);
    expect(got.list.length).toBeLessThan(500);
    expect(second!.error).toMatch(/at most 2,000 can be given/);
    expect(second!.resultText).not.toContain('xxxxx');
  });

  it('stops giving results at the total, whatever calls are left', async () => {
    const each: HostTool[] = ['search_payments', 'list_files'].map((name) => ({ ...rows, name }));
    let turn = 0;
    const alternate = scripted(scriptedMeta(), (req) => ((req.schema!.schema.properties as { step: { enum: string[] } }).step.enum.includes('call') ? callStep(turn++ % 2 ? 'search_payments' : 'list_files') : outputStep({ ok: true })));
    const r = await loop(alternate, { tools: each, maxSteps: 30, maxResultChars: 1500, maxTotalChars: 4000 });
    const given = r.steps.reduce((s, x) => s + x.resultText.length, 0);
    expect(given).toBeLessThanOrEqual(4000 + r.steps.length * 40);
    expect(r.steps.length).toBeLessThan(6);
  });

  it('tells the model what is wrong with a call, and goes on; an error of the app’s own ends it', async () => {
    const other: HostTool = { ...echo, name: 'list_files', argsSchema: { type: 'object', additionalProperties: false, required: ['at'], properties: { at: { type: 'string' } } } };
    const p = scripted(scriptedMeta(), (_r, n) => [callStep('nothing'), callStep('read_section', { say: 'a', at: 'b' }), callStep('read_section', { say: 'a' }), callStep('read_section', { say: 'a' }), outputStep({ ok: true })][n - 1]);
    const r = await loop(p, { tools: [echo, other] });
    expect(r.steps.map((s) => s.error)).toEqual(['Choose one of the tools: read_section, list_files.', 'read_section takes say, not at.', undefined, 'You made this same call in the step before: use its result, or change the call.']);
    const broken: HostTool = { ...echo, run: () => Promise.reject(new Error('disk')) };
    await expect(loop(scripted(scriptedMeta(), () => callStep('read_section', { say: 'a' })), { tools: [broken] })).rejects.toThrow('disk');
  });

  it('an answer not in the form asked for is asked for once more, saying why', async () => {
    const p = scripted(scriptedMeta(), (_r, n) => outputStep(n === 1 ? { wrong: 1 } : { ok: true }));
    const checkAnswer = (s: Record<string, unknown>) => ((s.output as { ok?: boolean }).ok ? null : 'ok is missing');
    expect((await loop(p, { checkAnswer })).answer.output).toEqual({ ok: true });
    expect(p.seen[1]!.prompt).toMatch(/ok is missing/);
    const bad = scripted(scriptedMeta(), () => outputStep({ wrong: 1 }));
    await expect(loop(bad, { checkAnswer })).rejects.toBeInstanceOf(ProviderFailedError);
    expect(bad.seen).toHaveLength(2);
    await expect(loop(scripted(scriptedMeta(), () => 'not a step'))).rejects.toBeInstanceOf(ProviderFailedError);
  });

  it('stopped, or out of time, it sends nothing more', async () => {
    const stop = new AbortController();
    const p = scripted(scriptedMeta(), () => {
      stop.abort();
      return callStep('read_section', { say: 'x' });
    });
    const ran = vi.fn(() => ({}));
    await expect(loop(p, { tools: [{ ...echo, run: ran }] }, { write: () => undefined, signal: stop.signal })).rejects.toThrow('Cancelled');
    expect(p.seen).toHaveLength(1);
    expect(ran).not.toHaveBeenCalled();
    const slow = scripted(scriptedMeta(), (_r, n) => callStep('read_section', { say: String(n) }), { durationMs: 40_000 });
    await expect(loop(slow, { totalMs: 60_000 })).rejects.toThrow(/did not answer within 1 minutes/);
    expect(slow.seen.map((x) => x.timeoutMs)).toEqual([60_000, 20_000]);
  });

  it('gives a strict schema every field, each null when not used, and two tools no argument of one name and two meanings', () => {
    expect(argsSchemaOf([echo, rows])).toEqual({ type: 'object', additionalProperties: false, required: ['say'], properties: { say: { type: ['string', 'null'] } } });
    const clash: HostTool = { ...echo, name: 'clash', argsSchema: { type: 'object', properties: { say: { type: 'number' } } } };
    expect(() => argsSchemaOf([echo, clash])).toThrow(/different arguments called say/);
  });
});

describe('the files a job’s tools may read', () => {
  let dir: string;
  let scratch: string;
  let outside: string;
  const DECLARED = ['digest.json', 'transactions.jsonl'];
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'ch-host-tools-'));
    scratch = path.join(dir, 'job_1');
    outside = path.join(dir, 'secret.json');
    await mkdir(scratch);
    await writeFile(outside, '{"secret":"outside the scratch directory"}');
    await writeFile(path.join(scratch, 'digest.json'), JSON.stringify({ focus: { total: 12.5, list: [{ id: 'a', v: 1 }] }, long: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'y'.repeat(80)])) }));
    await writeFile(path.join(scratch, 'transactions.jsonl'), [{ id: 'tx_1', date: '2026-07-01', account: 'bank', payee: 'Example Mart', person: null, description: 'EXAMPLE MART 12', amount: -20, category: 'groceries' }, { id: 'tx_2', date: '2026-07-09', account: 'card', payee: null, person: 'Alex Reed', description: 'REF DINNER', amount: 30, category: null }].map((r) => JSON.stringify(r)).join('\n') + '\n');
    await writeFile(path.join(scratch, 'notes.txt'), 'not declared');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const refused = async (name: string, declared = DECLARED) => {
    const err = await readDeclared(scratch, declared, name).then(
      (t) => `READ: ${t}`,
      (e: unknown) => e,
    );
    expect(err, name).toBeInstanceOf(HostToolError);
    expect((err as Error).message, name).not.toContain('outside the scratch directory');
  };

  it('are the ones it declared, by their plain names: no path, no way up, nothing else in there', async () => {
    expect(await readDeclared(scratch, DECLARED, 'digest.json')).toContain('12.5');
    for (const name of ['../secret.json', './digest.json', 'x/../digest.json', '..', '.', '', outside, '/etc/passwd', 'digest.json\0.txt', '..\\secret.json', 'notes.txt', 'missing.json', 'DIGEST.JSON']) await refused(name);
    // Declaring one does not let a path through.
    await refused('../secret.json', ['../secret.json']);
    await refused(outside, [outside]);
  });

  it('are never links: not out of the directory, not back into it, not a directory', async () => {
    await rm(path.join(scratch, 'digest.json'));
    await symlink(outside, path.join(scratch, 'digest.json'));
    await refused('digest.json');
    await rm(path.join(scratch, 'digest.json'));
    await symlink('../secret.json', path.join(scratch, 'digest.json'));
    await refused('digest.json');
    await rm(path.join(scratch, 'digest.json'));
    await symlink('notes.txt', path.join(scratch, 'digest.json'));
    await refused('digest.json');
    await rm(path.join(scratch, 'digest.json'));
    await mkdir(path.join(scratch, 'digest.json'));
    await refused('digest.json');
  });

  it('are found when the directory itself is reached by a link', async () => {
    const alias = path.join(dir, 'alias');
    await symlink(scratch, alias);
    expect(await readDeclared(alias, DECLARED, 'digest.json')).toContain('12.5');
  });

  it('the tools: only the declared files are listed; a tool is there only for a file that is', async () => {
    const tools = jobHostTools(scratch, DECLARED);
    expect(tools.map((t) => t.name)).toEqual(['list_files', 'read_section', 'search_payments']);
    expect(() => checkHostTools(tools, 'monthly-review')).not.toThrow();
    expect(jobHostTools(scratch, ['digest.json']).map((t) => t.name)).toEqual(['list_files', 'read_section']);
    const ctx = { step: 1, maxChars: 1500, describe: () => undefined };
    const listed = (await tools[0]!.run({}, ctx)) as { files: { file: string }[] };
    expect(listed.files.map((f) => f.file)).toEqual(DECLARED);
    expect(JSON.stringify(listed)).not.toContain('notes.txt');

    const read = (at: string | null) => tools[1]!.run({ path: at }, ctx) as Promise<Record<string, unknown>>;
    expect(await read('focus.total')).toEqual({ path: 'focus.total', value: 12.5 });
    expect(await read('digest.focus.list[a].v')).toEqual({ path: 'focus.list[0].v', value: 1 });
    // Too long to give whole: what is in it.
    const outline = await read('long');
    expect(outline.tooLong).toMatch(/read one of its parts/);
    expect(JSON.stringify(outline)).not.toContain('yyyyyyyyyy');
    expect(await read(null)).toMatchObject({ holds: { focus: expect.anything() as unknown } });
    await expect(read('focus.nothing')).rejects.toThrow(/"focus" has total, list/);
    for (const at of ['../secret.json', '/etc/passwd', '__proto__', 'constructor', '..', 'focus.list.length', 'a\0b']) await expect(read(at), at).rejects.toBeInstanceOf(HostToolError);

    const search = (args: Record<string, unknown>) => tools[2]!.run(args, ctx) as Promise<{ count: number; payments: { id: string }[] }>;
    const found = async (args: Record<string, unknown>) => (await search(args)).payments.map((x) => x.id);
    expect(await found({})).toEqual(['tx_2', 'tx_1']);
    expect(await found({ text: 'mart example' })).toEqual(['tx_1']);
    expect(await found({ text: 'alex' })).toEqual(['tx_2']);
    expect(await found({ min: -25 })).toEqual(['tx_2']);
    expect(await found({ max: 25, from: '2026-07-01', to: '2026-07-31' })).toEqual(['tx_1']);
    expect(await found({ category: 'uncategorised' })).toEqual(['tx_2']);
    expect(await found({ accountId: 'card' })).toEqual(['tx_2']);
    expect(await search({ limit: 1 })).toMatchObject({ count: 2, listed: 1 });
    await expect(search({ from: '2026-13-01' })).rejects.toThrow(/must be a date/);
    await expect(search({ from: '2026-08-01', to: '2026-07-01' })).rejects.toThrow(/is after/);
  });

  it('a model that asks for another file by a tool’s argument gets nothing of it', async () => {
    await rm(path.join(scratch, 'digest.json'));
    await symlink(outside, path.join(scratch, 'digest.json'));
    const p = scripted(scriptedMeta(), (_r, n) => [callStep('read_section', { path: '../secret.json' }), callStep('read_section', { path: 'secret' }), callStep('list_files'), outputStep({ ok: true })][n - 1]);
    const r = await loop(p, { tools: jobHostTools(scratch, DECLARED) });
    expect(r.steps.every((s) => s.error)).toBe(true);
    expect(text(p.seen.at(-1)!.history!)).not.toContain('outside the scratch directory');
  });

  it('are not a second name for a file outside', async () => {
    await rm(path.join(scratch, 'digest.json'));
    await link(outside, path.join(scratch, 'digest.json'));
    await refused('digest.json');
  });
});

// ─── Jobs, end to end, on each kind of provider ──────────────────────────────────────────────────

/** An ACP agent that answers from a script (a list of steps, by how many results it has been given) and logs what it is sent. */
const FAKE_AGENT = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined || !msg.method) return;
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') return reply({ protocolVersion: 1, agentInfo: { name: 'Fake agent', version: '1.0.0' }, agentCapabilities: {} });
  if (msg.method === 'session/new') return reply({ sessionId: 's1', configOptions: [{ id: 'model', category: 'model', currentValue: 'fake-model', options: [{ value: 'fake-model', name: 'Fake' }] }] });
  if (msg.method !== 'session/prompt') return reply({});
  const text = msg.params.prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
  appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ text, allowed: process.env.CH_ACP_ALLOWED_TOOLS ?? null, cwd: msg.params.cwd ?? null }) + '\\n');
  const script = JSON.parse(readFileSync(process.env.FAKE_AGENT_SCRIPT, 'utf8'));
  const n = (text.match(/^(?:Result of step|Step) \\d+ \\(/gm) ?? []).length;
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(script[Math.min(n, script.length - 1)]) } } } });
  reply({ stopReason: 'end_turn' });
});
`;

const anthropicReply = (output: unknown) => {
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: JSON.stringify(output) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 100 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  return new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
const chatReply = (output: unknown) => new Response(JSON.stringify({ model: 'test-model', choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 }, provenance: { request_id: 'inf_1', alias: 'fast-chat', model_id: 'test-model', schema_valid: true, timings_ms: {} } }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('the month in review and insights after imports, with the app’s tools', () => {
  let demo: Demo;
  let month: string;
  let agentDir: string;
  let sessions: SessionLog;
  beforeAll(async () => {
    demo = await openDemo();
    month = demo.analytics.coverage().lastCompleteMonth!;
    agentDir = path.join(demo.dir, 'agent');
    await mkdir(path.join(agentDir, 'profile', 'antigravity-cli'), { recursive: true });
    await writeFile(path.join(agentDir, 'profile', 'antigravity-cli', 'antigravity-oauth-token'), 'fake\n');
    await writeFile(path.join(agentDir, 'fake-agent'), FAKE_AGENT);
    await chmod(path.join(agentDir, 'fake-agent'), 0o755);
    vi.stubEnv('FAKE_AGENT_LOG', path.join(agentDir, 'log.jsonl'));
    vi.stubEnv('FAKE_AGENT_SCRIPT', path.join(agentDir, 'script.json'));
    sessions = new SessionLog(path.join(demo.dir, 'work'));
    await sessions.init({ sweep: false });
  }, 60_000);
  let service: Server | undefined;
  afterEach(() => {
    vi.unstubAllGlobals();
    service?.close();
    service = undefined;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    sessions?.stop();
    await demo?.close();
  });

  const pounds = (v: number) => `£${Math.floor(Math.abs(v)).toLocaleString('en-GB')}`;
  /** A review whose every figure is the digest's, as a model that looked would write it. */
  const review = (extra: { body?: string } = {}) => {
    const d = buildMonthDigest(demo.store, demo.analytics, { month });
    const top = d.focus.categories.top[1]!;
    const evidence = [{ type: 'computed', ids: null, id: null, metric: 'focus.spending.total', value: d.focus.spending.total, label: null }];
    return {
      review: {
        title: 'A usual month, with money left over',
        keyPoints: [{ text: `Spending came to ${pounds(d.focus.spending.total)}.`, evidence }],
        sections: [{ id: 'month', heading: 'Why the month looked like this', body: extra.body ?? `- ${top.name} took ${pounds(top.amount)}.` }],
        caveats: [],
        confidence: 'medium',
        evidence,
      },
      actions: [],
      dropActions: d.actions!.open.map((a) => ({ key: a.key, reason: 'No longer worth asking' })),
      watch: [],
      followUp: [],
      proposals: [],
      insights: [],
      figures: [
        { figure: pounds(d.focus.spending.total), path: 'focus.spending.total', txId: null },
        { figure: pounds(top.amount), path: `focus.categories.top[${top.id}].amount`, txId: null },
      ],
    };
  };
  const LOOK = [callStep('read_section', { path: 'verdictInputs' }), callStep('read_section', { path: 'focus.categories.top' }), callStep('search_payments', { text: 'rent', limit: 3 })];
  const reviewScript = () => [...LOOK, outputStep(review())];
  const insightsScript = () => [
    callStep('list_files'),
    callStep('read_section', { path: 'coverage' }),
    outputStep({ insights: [{ kind: 'note', pages: ['overview'], subject: { accountId: null, instrumentId: null, category: null, taxYear: null, month: null }, title: 'A note from the script', body: 'Something the digest shows.', confidence: 'medium', evidence: [{ type: 'account', ids: null, id: demo.store.accounts[0]!.id, metric: null, value: null, label: null }], expiresInDays: 30 }] }),
  ];

  /** Each kind of provider, real driver and all, answering from the script. */
  const providers: { name: string; destination?: string; make: (script: unknown[]) => Promise<{ provider: ModelProvider; model?: string; sent: () => Promise<string[]> }> }[] = [
    {
      name: 'inference',
      make: (script) => {
        // Its client is its own (a long wait for the first byte), so it is given a service to talk to.
        const sent: string[] = [];
        service = createServer((req, res) => {
          let raw = '';
          req.on('data', (c: Buffer) => (raw += c.toString()));
          req.on('end', () => {
            if (req.method !== 'POST') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', aliases: { 'fast-chat': { state: 'ready' } } }));
            const body = JSON.parse(raw) as { messages: { role: string; content: unknown }[]; tools?: unknown };
            const said = body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : (m.content as { text?: string }[]).map((x) => x.text ?? '').join('\n')));
            sent.push(raw);
            void chatReply(body.tools === undefined ? script[resultsIn(said).length] : { error: 'given tools' })
              .text()
              .then((t) => res.writeHead(200, { 'content-type': 'application/json' }).end(t));
          });
        });
        return new Promise((resolve) => {
          service!.listen(0, '127.0.0.1', () => {
            const { port } = service!.address() as AddressInfo;
            resolve({ provider: new LocalInferenceProvider({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test', waitUpToMs: 5000 }), model: 'fast-chat', sent: () => Promise.resolve(sent) });
          });
        });
      },
    },
    {
      name: 'openai-compat',
      destination: 'origin:https://models.example',
      make: (script) => {
        const sent: string[] = [];
        const fetch = ((_url: string, init: RequestInit) => {
          const body = JSON.parse(init.body as string) as { messages: { role: string; content: string }[]; tools?: unknown };
          expect(body.tools).toBeUndefined();
          sent.push(init.body as string);
          return Promise.resolve(chatReply(script[resultsIn(body.messages.filter((m) => m.role === 'user').map((m) => m.content)).length]));
        }) as unknown as typeof globalThis.fetch;
        const lookup = () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]);
        const provider = new OpenAiCompatProvider({ id: 'example-models', label: 'Example models', destination: 'Example models', destinationKey: 'origin:https://models.example', locality: 'external', billing: 'metered', baseUrl: 'https://models.example/v1', apiKey: 'test', discoverModels: false, models: [{ id: 'test-model', label: 'Test' }], fetch, lookup });
        return Promise.resolve({ provider, model: 'test-model', sent: () => Promise.resolve(sent) });
      },
    },
    {
      name: 'anthropic',
      destination: 'Anthropic',
      make: (script) => {
        const sent: string[] = [];
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
          const raw = init?.body ? (init.body as string) : await (input as Request).text();
          const body = JSON.parse(raw) as { messages: { role: string; content: string | { text?: string }[] }[]; tools?: unknown };
          expect(body.tools).toBeUndefined();
          sent.push(raw);
          return anthropicReply(script[resultsIn(body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((x) => x.text ?? '').join('\n')))).length]);
        });
        return Promise.resolve({ provider: new AnthropicApiProvider({ apiKey: 'sk-test' }), model: 'sonnet', sent: () => Promise.resolve(sent) });
      },
    },
    {
      name: 'acp',
      destination: 'google-antigravity',
      make: async (script) => {
        await writeFile(path.join(agentDir, 'script.json'), JSON.stringify(script));
        await writeFile(path.join(agentDir, 'log.jsonl'), '');
        const provider = new AcpProvider({ id: 'antigravity', label: 'Antigravity', destination: 'Google (Antigravity)', destinationKey: 'google-antigravity', command: path.join(agentDir, 'fake-agent'), args: [], profileDir: path.join(agentDir, 'profile'), antigravity: true, skipCanary: true });
        return { provider, model: 'fake-model', sent: async () => (await readFile(path.join(agentDir, 'log.jsonl'), 'utf8')).split('\n').filter(Boolean) };
      },
    },
  ];

  let n = 0;
  const runJob = async (kind: 'monthly-review' | 'insights-after-import', provider: ModelProvider, model: string | undefined, allowed: string[], o: { extra?: ModelProvider[]; fallback?: { engine: string; model: string }; during?: (job: JobRecord) => void } = {}) => {
    await demo.store.setSettings({ ...demo.store.settings, models: { allowedDestinations: allowed, tasks: { [kind]: { engine: provider.meta.id, ...(model ? { model } : {}), ...(o.fallback ? { fallback: o.fallback } : {}) } } } });
    const work = path.join(demo.dir, 'work');
    const proposals = ProposalService.forWorkDir(demo.store, work);
    await proposals.init();
    const runner = new JobRunner(demo.store, demo.analytics, { ...demo.config, workDir: work }, { autoRun: false, proposals, sessions, models: runtime(provider, ...(o.extra ?? [])) });
    await runner.init();
    try {
      const job = runner.enqueue({ kind, params: kind === 'monthly-review' ? { month, asLatest: true, run: ++n } : { importIds: [], run: ++n }, trigger: 'owner' })!;
      for (let i = 0; i < 1000 && ['queued', 'running'].includes(runner.get(job.id)!.status); i++) await new Promise((r) => setTimeout(r, 10));
      return runner.get(job.id)!;
    } finally {
      runner.stop();
    }
  };

  for (const p of providers) {
    it(`${p.name}: writes a month in review, looking up what it quotes`, async () => {
      const { provider, model, sent } = await p.make(reviewScript());
      expect(providerFitsTask(provider.meta, 'monthly-review')).toBe(true);
      const job = await runJob('monthly-review', provider, model, p.destination ? [p.destination] : []);
      expect(job.error).toBeUndefined();
      expect(job).toMatchObject({ status: 'succeeded', engine: provider.meta.id, turns: 4 });
      const written = demo.store.insights.find((i) => i.kind === 'month-review' && i.status === 'active' && i.provenance.jobId === job.id)!;
      expect(written).toMatchObject({ title: 'A usual month, with money left over', provenance: { engine: provider.meta.id, promptVersion: 'monthly-review-9' } });
      expect(written.unchecked).toBeUndefined();
      const messages = await sent();
      expect(messages).toHaveLength(4);
      // The payments file is searched here, never sent: no message holds more than what was asked for.
      const all = demo.store.transactions().length;
      expect(all).toBeGreaterThan(1000);
      expect((messages.at(-1)!.match(/tx_[0-9a-f]{16}/g) ?? []).length).toBeLessThan(200);
      const s = sessions.list().find((x) => x.jobId === job.id)!;
      expect(s).toMatchObject({ status: 'succeeded', engine: provider.meta.id, tools: ['list_files', 'read_section', 'search_payments'] });
      const transcript = (await readFile(path.join(demo.dir, 'work', s.transcript.path), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(transcript.filter((e) => e.type === 'finance.tool').map((e) => [e.step, e.tool, typeof e.result])).toEqual([[1, 'read_section', 'string'], [2, 'read_section', 'string'], [3, 'search_payments', 'string']]);
    });

    it(`${p.name}: writes insights after imports`, async () => {
      const { provider, model, sent } = await p.make(insightsScript());
      const job = await runJob('insights-after-import', provider, model, p.destination ? [p.destination] : []);
      expect(job.error).toBeUndefined();
      expect(job).toMatchObject({ status: 'succeeded', engine: provider.meta.id, turns: 3, summary: '1 insight(s)' });
      expect(await sent()).toHaveLength(3);
      expect(demo.store.insights.some((i) => i.title === 'A note from the script' && i.provenance.jobId === job.id)).toBe(true);
    });

    if (p.destination)
      it(`${p.name}: not approved, nothing is sent`, async () => {
        const { provider, model, sent } = await p.make(reviewScript());
        const job = await runJob('monthly-review', provider, model, []);
        expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/Allow it in Settings → Models first/) as string });
        expect(await sent()).toEqual([]);
      });
  }

  it('an ACP agent has no tool of its own, and is sent nothing until its canary has passed', async () => {
    const acp = providers.find((p) => p.name === 'acp')!;
    const { sent } = await acp.make(reviewScript());
    // This agent never tries a tool, so nothing shows its gate works: it is not trusted with your data.
    const strict = new AcpProvider({ id: 'antigravity', label: 'Antigravity', destination: 'Google (Antigravity)', destinationKey: 'google-antigravity', command: path.join(agentDir, 'fake-agent'), args: [], profileDir: path.join(agentDir, 'profile'), antigravity: true });
    const job = await runJob('monthly-review', strict, 'fake-model', ['google-antigravity']);
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/canary/) as string });
    expect((await sent()).every((l) => l.includes('Security canary') && !l.includes('read_section'))).toBe(true);

    const { provider, sent: said } = await acp.make(reviewScript());
    await runJob('monthly-review', provider, 'fake-model', ['google-antigravity']);
    for (const l of await said()) expect(JSON.parse(l)).toMatchObject({ allowed: '' });
  });

  it('consent taken back while it works stops it at its next step, and the fallback is not tried', async () => {
    const back = scripted(scriptedMeta({ id: 'spare' }), () => outputStep(review()));
    const cloud: ScriptedProvider = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), async () => {
      await demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, allowedDestinations: [] } });
      return LOOK[0];
    });
    const job = await runJob('monthly-review', cloud, 'script', ['origin:https://cloud.example'], { extra: [back], fallback: { engine: 'spare', model: 'script' } });
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/is not enabled/) as string });
    expect(cloud.seen).toHaveLength(1);
    expect(back.seen).toEqual([]);
  });

  it('the task given to another provider while it works: an outside one stops at its next step, whatever is still approved', async () => {
    const here = scripted(scriptedMeta({ id: 'here' }), (req) => reviewScript()[resultsOf(req).length]);
    const give = (engine: string) => demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, tasks: { 'monthly-review': { engine, model: 'script' } } } });
    const cloud: ScriptedProvider = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), async () => {
      await give('here');
      return LOOK[0];
    });
    const job = await runJob('monthly-review', cloud, 'script', ['origin:https://cloud.example'], { extra: [here] });
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/no longer chosen for this task/) as string });
    expect([cloud.seen.length, here.seen.length]).toEqual([1, 0]);
    expect(demo.store.settings.models.allowedDestinations).toEqual(['origin:https://cloud.example']);

    // One on this machine goes on: nothing it is given leaves. So does another model of the same provider.
    const local: ScriptedProvider = scripted(scriptedMeta({ id: 'here' }), async (req) => {
      await give('cloud');
      return reviewScript()[resultsOf(req).length];
    });
    expect((await runJob('monthly-review', local, 'script', ['origin:https://cloud.example'], { extra: [cloud] })).status).toBe('succeeded');
    const same: ScriptedProvider = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), async (req) => {
      await demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, tasks: { 'monthly-review': { engine: 'cloud', model: 'another' } } } });
      return reviewScript()[resultsOf(req).length];
    });
    expect((await runJob('monthly-review', same, 'script', ['origin:https://cloud.example'])).status).toBe('succeeded');
  });

  it('Claude, in one run of its own, is not asked again once the task is another’s: its second answer is not sent for', async () => {
    const claude: ScriptedProvider = scripted(scriptedMeta({ id: 'claude-cli', locality: 'external', destination: 'Anthropic', destinationKey: 'anthropic', capabilities: { tools: ['scratch-read', 'scratch-search'], reasoning: 'effort' } }), async () => {
      await demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, tasks: { 'monthly-review': { engine: 'here', model: 'script' } } } });
      return review({ body: '- A sofa took £7,777.' });
    });
    const job = await runJob('monthly-review', claude, 'opus', ['Anthropic'], { extra: [scripted(scriptedMeta({ id: 'here' }), () => review())] });
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/no longer chosen for this task/) as string });
    expect(claude.seen).toHaveLength(1);
  });

  it('a fallback cleared while it works stops at its next step', async () => {
    const first = scripted(scriptedMeta({ id: 'first' }), () => Promise.reject(new ProviderUnavailableError('It is down.')));
    const spare: ScriptedProvider = scripted(scriptedMeta({ id: 'spare', locality: 'external' }), async () => {
      await demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, tasks: { 'monthly-review': { engine: 'first', model: 'script', fallback: null } } } });
      return LOOK[0];
    });
    const job = await runJob('monthly-review', first, 'script', ['origin:https://spare.example'], { extra: [spare], fallback: { engine: 'spare', model: 'script' } });
    expect(job).toMatchObject({ status: 'failed', error: expect.stringMatching(/no longer chosen/) as string });
    expect(spare.seen).toHaveLength(1);
  });

  it('a fallback does the whole job when the first fails half way, and what the first spent counts', async () => {
    const first = scripted(scriptedMeta({ id: 'first' }), (_r, n) => (n < 3 ? LOOK[n - 1] : Promise.reject(new ProviderFailedError('It gave up.'))), { costUsd: 0.1 });
    const spare = scripted(scriptedMeta({ id: 'spare' }), (req) => reviewScript()[resultsOf(req).length]);
    const job = await runJob('monthly-review', first, 'script', [], { extra: [spare], fallback: { engine: 'spare', model: 'script' } });
    expect(job.error).toBeUndefined();
    expect(job).toMatchObject({ status: 'succeeded', engine: 'spare', attempts: [{ engine: 'first', status: 'failed', costUsd: 0.2 }, { engine: 'spare', status: 'succeeded' }] });
  });

  it('a figure it made up is told back once, and kept as unchecked when it stands by it', async () => {
    const invented = scripted(scriptedMeta(), (req) => [...LOOK, outputStep(review({ body: '- A sofa took £7,777.' }))][resultsOf(req).length]);
    const job = await runJob('monthly-review', invented, 'script', []);
    expect(job.status).toBe('succeeded');
    expect(invented.seen).toHaveLength(8);
    expect(invented.seen[4]!.prompt).toMatch(/could not be traced: £7,777\./);
    expect(demo.store.insights.find((i) => i.provenance.jobId === job.id && i.kind === 'month-review')!.unchecked).toEqual(['£7,777']);
  });

  it('a question stops too: consent taken back after its first step, the second is not sent, nor to a fallback', async () => {
    const cloud: ScriptedProvider = scripted(scriptedMeta({ id: 'cloud', locality: 'external' }), async () => {
      await demo.store.setSettings({ ...demo.store.settings, models: { ...demo.store.settings.models, allowedDestinations: [] } });
      return { ...callStep('balances'), answer: null, figures: null, confidence: null, caveats: null, cannotAnswer: null };
    });
    const spare = scripted(scriptedMeta({ id: 'spare' }), () => ({}));
    await demo.store.setSettings({ ...demo.store.settings, models: { allowedDestinations: ['origin:https://cloud.example'], tasks: { ask: { engine: 'cloud', model: 'script', fallback: { engine: 'spare', model: 'script' } } } } });
    const asks = new AskService(demo.store, demo.analytics, { ...demo.config, workDir: path.join(demo.dir, 'work') }, sessions, undefined, runtime(cloud, spare));
    await asks.init({ sweep: false });
    const c = await asks.start({ question: 'How much is in my accounts?' });
    for (let i = 0; i < 500 && ['queued', 'running'].includes(asks.get(c.id)!.turns[0]!.status); i++) await new Promise((r) => setTimeout(r, 10));
    asks.stop();
    expect(asks.get(c.id)!.turns[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/is not enabled/) as string });
    expect(asks.get(c.id)!.turns[0]!.steps).toHaveLength(1);
    expect([cloud.seen.length, spare.seen.length]).toEqual([1, 0]);
  });

  it('a step in no form at all is the provider’s failure: its fallback takes over, for a job and for a question', async () => {
    const lost = () => scripted(scriptedMeta({ id: 'first' }), () => ({ nonsense: 1 }));
    const spare = scripted(scriptedMeta({ id: 'spare' }), (req) => reviewScript()[resultsOf(req).length]);
    const first = lost();
    expect(await runJob('monthly-review', first, 'script', [], { extra: [spare], fallback: { engine: 'spare', model: 'script' } })).toMatchObject({ status: 'succeeded', engine: 'spare' });
    expect(first.seen).toHaveLength(1);
    const blank = { answer: null, figures: null, confidence: null, caveats: null, cannotAnswer: null };
    const answers = scripted(scriptedMeta({ id: 'spare' }), (req) => (resultsOf(req).length ? { step: 'answer', why: '', tool: null, args: null, ...blank, answer: 'Nothing to say.', figures: [], confidence: 'high', caveats: [], cannotAnswer: true } : { ...callStep('balances'), ...blank }));
    await demo.store.setSettings({ ...demo.store.settings, models: { allowedDestinations: [], tasks: { ask: { engine: 'first', model: 'script', fallback: { engine: 'spare', model: 'script' } } } } });
    const asks = new AskService(demo.store, demo.analytics, { ...demo.config, workDir: path.join(demo.dir, 'work') }, sessions, undefined, runtime(lost(), answers));
    await asks.init({ sweep: false });
    const c = await asks.start({ question: 'What is there?' });
    for (let i = 0; i < 500 && ['queued', 'running'].includes(asks.get(c.id)!.turns[0]!.status); i++) await new Promise((r) => setTimeout(r, 10));
    asks.stop();
    expect(asks.get(c.id)!.turns[0]).toMatchObject({ status: 'answered', fellBack: expect.stringMatching(/not in the form asked for/) as string });
  });

  it('Claude keeps its own file tools, and its prompt says so', async () => {
    const claude = scripted(scriptedMeta({ id: 'claude-cli', locality: 'external', destination: 'Anthropic', destinationKey: 'anthropic', capabilities: { tools: ['scratch-read', 'scratch-search', 'web-search', 'web-fetch'], reasoning: 'effort' } }), () => review());
    const job = await runJob('monthly-review', claude, 'opus', ['Anthropic']);
    expect(job.error).toBeUndefined();
    expect(claude.seen).toHaveLength(1);
    expect(claude.seen[0]!.tools).toEqual(['scratch-read', 'scratch-search']);
    expect(claude.seen[0]!.prompt).toMatch(/^Read \.\/digest\.json with the Read tool\./);
    expect(sessions.list().find((x) => x.jobId === job.id)!.tools).toEqual(['Read', 'Grep', 'Glob']);
  });

  it('Claude stays the default for both; any provider that answers in a schema can be picked', () => {
    for (const task of ['monthly-review', 'insights-after-import'] as const) {
      expect(resolveTask(task)).toMatchObject({ engine: 'claude-cli', model: 'opus' });
      expect(resolveTask(task, { [task]: { engine: 'inference' } })).toMatchObject({ engine: 'inference', model: 'fast-chat', thinking: true });
      expect(providerFitsTask(scriptedMeta(), task)).toBe(true);
      expect(providerFitsTask(scriptedMeta({ capabilities: { hostTools: false } }), task)).toBe(false);
      expect(providerFitsTask(scriptedMeta({ capabilities: { personalEligible: false } }), task)).toBe(false);
    }
    // Research needs the web, which the app has no tool for.
    expect(providerFitsTask(scriptedMeta(), 'research')).toBe(false);
    expect(JOB_DEFS['research-provider'].reads).toBeUndefined();
  });
});
