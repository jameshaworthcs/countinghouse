// Canonical transcript event emitters shared across protocol drivers.
//
// Drivers emit allowlisted fields only (never raw base64 bytes) so sessions.ts's Session.learn()
// and Sessions.tsx render every provider uniformly while keeping historical transcripts compatible.

import type { ProviderMeta } from '../../shared/providers';
import type { TranscriptSink } from '../sessions';

export function emitModelRequest(
  sink: TranscriptSink | undefined,
  meta: ProviderMeta,
  fields: {
    model: string;
    effort?: string;
    thinking?: boolean;
    tools?: string[];
    systemPrompt?: string;
    prompt: string;
    schema?: unknown;
    files?: { name?: string; mediaType?: string; bytes?: number; source?: unknown }[];
    extra?: Record<string, unknown>;
  },
): void {
  sink?.write({
    type: 'finance.request',
    engine: meta.id,
    providerLabel: meta.label,
    destination: meta.destination,
    model: fields.model,
    ...(fields.effort ? { effort: fields.effort } : {}),
    ...(fields.thinking !== undefined ? { thinking: fields.thinking } : {}),
    tools: fields.tools ?? [],
    ...(fields.systemPrompt ? { systemPrompt: fields.systemPrompt } : {}),
    prompt: fields.prompt,
    ...(fields.schema !== undefined ? { schema: fields.schema } : {}),
    ...(fields.files?.length ? { files: fields.files } : {}),
    ...(fields.extra ?? {}),
  });
}

export function emitModelInit(sink: TranscriptSink | undefined, info: { model?: string; agentVersion?: string; tools?: string[]; permissionMode?: string }): void {
  sink?.write({
    type: 'model.init',
    ...(info.model ? { model: info.model } : {}),
    ...(info.agentVersion ? { agentVersion: info.agentVersion } : {}),
    ...(info.tools ? { tools: info.tools } : {}),
    ...(info.permissionMode ? { permissionMode: info.permissionMode } : {}),
  });
}

export function emitModelThinking(sink: TranscriptSink | undefined, text: string): void {
  if (!text) return;
  sink?.write({ type: 'model.thinking', text });
}

export function emitModelToolCall(sink: TranscriptSink | undefined, info: { id?: string; name: string; kind?: string; title?: string; input?: unknown }): void {
  sink?.write({
    type: 'model.tool_call',
    ...(info.id ? { id: info.id } : {}),
    name: info.name,
    ...(info.kind ? { kind: info.kind } : {}),
    ...(info.title ? { title: info.title } : {}),
    ...(info.input !== undefined ? { input: info.input } : {}),
  });
}

export function emitModelToolResult(sink: TranscriptSink | undefined, info: { id?: string; name?: string; isError?: boolean; output?: unknown }): void {
  sink?.write({
    type: 'model.tool_result',
    ...(info.id ? { id: info.id } : {}),
    ...(info.name ? { name: info.name } : {}),
    ...(info.isError ? { is_error: true } : {}),
    ...(info.output !== undefined ? { output: info.output } : {}),
  });
}

export function emitModelPermission(sink: TranscriptSink | undefined, info: { tool: string; kind?: string; decision: 'allow' | 'deny'; reason: string; paths?: string[] }): void {
  sink?.write({
    type: 'model.permission',
    tool: info.tool,
    ...(info.kind ? { kind: info.kind } : {}),
    decision: info.decision,
    reason: info.reason,
    ...(info.paths?.length ? { paths: info.paths } : {}),
  });
}

export function emitModelResult(
  sink: TranscriptSink | undefined,
  info: {
    subtype: string;
    model?: string;
    agentVersion?: string;
    usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; thinkingTokens?: number };
    costUsd?: number;
    durationMs: number;
    turns?: number;
    structuredOutput?: unknown;
    text?: string;
    provenance?: Record<string, unknown>;
  },
): void {
  sink?.write({
    type: 'result',
    subtype: info.subtype,
    ...(info.model ? { model: info.model } : {}),
    ...(info.agentVersion ? { agentVersion: info.agentVersion } : {}),
    ...(info.usage
      ? {
          usage: {
            ...(info.usage.inputTokens !== undefined ? { input_tokens: info.usage.inputTokens } : {}),
            ...(info.usage.outputTokens !== undefined ? { output_tokens: info.usage.outputTokens } : {}),
            ...(info.usage.cacheReadTokens !== undefined ? { cache_read_input_tokens: info.usage.cacheReadTokens } : {}),
            ...(info.usage.thinkingTokens !== undefined ? { thinking_tokens: info.usage.thinkingTokens } : {}),
          },
        }
      : {}),
    ...(info.costUsd !== undefined ? { total_cost_usd: info.costUsd } : {}),
    duration_ms: info.durationMs,
    ...(info.turns !== undefined ? { num_turns: info.turns } : {}),
    ...(info.structuredOutput !== undefined ? { structured_output: info.structuredOutput } : {}),
    ...(info.structuredOutput === undefined && info.text ? { result: info.text } : {}),
    ...(info.provenance ? { provenance: info.provenance } : {}),
  });
}
