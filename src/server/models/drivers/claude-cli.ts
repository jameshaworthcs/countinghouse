// Claude Code CLI driver (`claude-cli`): wraps the locked-down `claude -p` runner behind ModelProvider.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AbstractTool, ModelDescriptor, ProviderMeta } from '../../../shared/providers';
import { CLAUDE_MODELS, EFFORTS } from '../../../shared/tasks';
import { lockedDownArgs, resolveClaudeBin, runClaudeCli, runProcess } from '../../ingest/claude-cli';
import { cliEnv } from '../env';
import { ProviderFailedError, ProviderUnavailableError, type ModelProvider, type ProviderStatus, type UnifiedModelRequest, type UnifiedModelResult } from '../types';

/** Map Counting House abstract tools to Claude Code CLI tool names. */
export function claudeToolsFor(tools: AbstractTool[] | undefined): string[] {
  if (!tools?.length) return [];
  const out = new Set<string>();
  for (const t of tools) {
    if (t === 'scratch-read') out.add('Read');
    else if (t === 'scratch-search') {
      out.add('Grep');
      out.add('Glob');
    } else if (t === 'web-search') out.add('WebSearch');
    else if (t === 'web-fetch') out.add('WebFetch');
  }
  return [...out];
}

export class ClaudeCliProvider implements ModelProvider {
  readonly meta: ProviderMeta = {
    id: 'claude-cli',
    label: 'Claude, via your Claude login',
    driver: 'claude-cli',
    locality: 'external',
    destination: 'Anthropic',
    destinationKey: 'anthropic',
    billing: 'subscription',
    capabilities: {
      vision: true,
      pdfNative: true,
      structuredOutput: true,
      tools: ['scratch-read', 'scratch-search', 'web-search', 'web-fetch'],
      hostTools: true,
      streaming: false,
      reasoning: 'effort',
      fileMode: 'scratch-dir',
    },
  };

  private cachedBin: string | null | undefined;

  constructor(private readonly workDir: string) {}

  configured(): boolean {
    return this.cachedBin !== null;
  }

  async resolveBin(force = false): Promise<string | null> {
    if (this.cachedBin === undefined || force) {
      this.cachedBin = await resolveClaudeBin();
    }
    return this.cachedBin;
  }

  async status(opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    const bin = await this.resolveBin(Boolean(opts.force));
    if (!bin) return { available: false, detail: 'claude CLI not found (install Claude Code and log in)' };
    try {
      const v = await runProcess(bin, ['--version'], { cwd: process.cwd(), env: cliEnv(), timeoutMs: 15_000 });
      if (v.code === 0) return { available: true, detail: `${v.stdout.trim()} at ${bin}, using your Claude login` };
      return { available: false, detail: `claude --version failed: ${v.stderr.slice(0, 200)}` };
    } catch (err) {
      return { available: false, detail: `claude CLI error: ${(err as Error).message}` };
    }
  }

  listModels(): Promise<ModelDescriptor[]> {
    return Promise.resolve(
      CLAUDE_MODELS.map((m) => ({
        id: m,
        label: m.charAt(0).toUpperCase() + m.slice(1),
        vision: true,
        pdfNative: true,
        structuredOutput: 'native',
        reasoning: 'effort',
        efforts: [...EFFORTS],
      })),
    );
  }

  async run(req: UnifiedModelRequest): Promise<UnifiedModelResult> {
    const bin = await this.resolveBin();
    if (!bin) throw new ProviderUnavailableError('The claude CLI is not installed or not logged in on this server.');
    const cwd = req.scratchDir ?? path.join(this.workDir, 'agent', 'empty');
    mkdirSync(cwd, { recursive: true, mode: 0o700 });

    const tools = claudeToolsFor(req.tools);
    const effort = req.effort ?? 'high';
    const prompt = req.history?.length
      ? [...req.history.map((m) => (m.role === 'user' ? m.content : `Your step: ${m.content}`)), req.prompt, '', 'Your next step:'].join('\n\n')
      : req.prompt;

    const schema = req.schema?.schema ?? { type: 'object' };
    const passAsArg = req.task === 'read-document' || req.task === 'check-reading' || req.task === 'read-receipt';
    const args = passAsArg
      ? ['-p', prompt, ...lockedDownArgs({ schema, tools: tools.join(','), model: req.model, effort, systemPrompt: req.systemPrompt })]
      : ['-p', ...lockedDownArgs({ schema, tools: tools.join(','), model: req.model, effort, systemPrompt: req.systemPrompt })];
    const started = Date.now();
    let cliOut: Awaited<ReturnType<typeof runClaudeCli>>;
    try {
      cliOut = await runClaudeCli(bin, args, {
        cwd,
        timeoutMs: req.timeoutMs ?? 900_000,
        signal: req.signal,
        ...(passAsArg ? {} : { input: prompt }),
        transcript: req.transcript,
        request: {
          model: req.model,
          effort,
          tools,
          systemPrompt: req.systemPrompt,
          prompt,
          schema,
        },
      });
    } catch (err) {
      if (req.signal?.aborted || (err as Error).message === 'Cancelled') throw err;
      throw new ProviderUnavailableError(`claude CLI error: ${(err as Error).message.slice(0, 300)}`);
    }
    const { result, stderr, stdout, code } = cliOut;
    if (!result) throw new ProviderFailedError(`claude CLI returned no JSON (exit ${code}). ${(stderr || stdout).trim().slice(0, 500)}`);
    if (result.is_error || result.structured_output === undefined || (result.subtype !== 'success' && result.subtype !== undefined)) {
      throw new ProviderFailedError(`claude CLI failed (${result.subtype ?? 'error'}): ${(result.result ?? stderr).slice(0, 500)}`);
    }
    const model = Object.keys(result.modelUsage ?? {})[0] ?? req.model;
    return {
      engine: this.meta.id,
      output: result.structured_output,
      text: JSON.stringify(result.structured_output),
      model,
      ...(typeof result.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}),
      durationMs: result.duration_ms ?? Date.now() - started,
      ...(typeof result.num_turns === 'number' ? { turns: result.num_turns } : {}),
    };
  }
}
