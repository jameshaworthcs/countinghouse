// Generalized OpenAI-compatible HTTP driver (`openai-compat`): supports OpenAI, Gemini
// OpenAI-compat, OpenRouter, Ollama, vLLM, LiteLLM, LM Studio, and any standard `/v1/chat/completions`
// server behind ModelProvider.
//
// HTTP providers declare NO web-search or web-fetch tools so they cannot be assigned to `research`.
// PDFs are automatically rendered to PNG pages at 150 dpi via `renderPdfPages`.

import { mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ModelDescriptor, ProviderMeta, ReasoningMode } from '../../../shared/providers';
import { EFFORTS } from '../../../shared/tasks';
import { renderPdfPages } from '../../ingest/inference-read';
import { insecureTransport, originDestinationKey, resolveUrlLocality, type LookupAllFn } from '../config';
import { emitModelInit, emitModelRequest, emitModelResult, emitModelThinking } from '../transcript';
import { ProviderFailedError, ProviderUnavailableError, type ModelProvider, type ProviderStatus, type UnifiedModelRequest, type UnifiedModelResult } from '../types';
import { extractJsonFromText } from './acp';

export interface OpenAiCompatDriverOptions {
  id: string;
  label: string;
  destination: string;
  destinationKey: string;
  locality: 'local' | 'external';
  billing: 'local' | 'metered' | 'subscription';
  baseUrl: string;
  /** Resolved API key value (from env var), optional for local servers like Ollama. */
  apiKey?: string | undefined;
  /** Env var name shown in status detail when missing (never the key value). */
  apiKeyEnv?: string | undefined;
  /** Whether an API key is required for this endpoint. */
  apiKeyRequired?: boolean;
  extraHeaders?: Record<string, string>;
  vision?: boolean;
  reasoning?: ReasoningMode;
  structuredMode?: 'json_schema' | 'json_object' | 'prompt';
  models?: ModelDescriptor[];
  discoverModels?: boolean;
  fetch?: typeof fetch;
  lookup?: LookupAllFn;
}

const NON_CHAT_MODEL_RE = /(?:^|\/)(?:text-embedding|embedding|whisper|tts-|dall-e|moderation|babbage|davinci|omni-moderation)/i;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

interface OpenAiChatResponse {
  id?: string;
  model?: string;
  choices?: {
    finish_reason?: string | null;
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
    };
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

interface OpenAiStreamChunk {
  model?: string;
  choices?: {
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
    };
  }[];
  usage?: OpenAiChatResponse['usage'];
}

export class OpenAiCompatProvider implements ModelProvider {
  readonly meta: ProviderMeta;
  private readonly baseUrl: string;
  private discoveredModels: ModelDescriptor[] | undefined;
  private localityResolvedAt = 0;

  constructor(private readonly opts: OpenAiCompatDriverOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.meta = {
      id: opts.id,
      label: opts.label,
      driver: 'openai-compat',
      locality: opts.locality,
      destination: opts.destination,
      destinationKey: opts.destinationKey,
      billing: opts.billing,
      capabilities: {
        vision: opts.vision ?? true,
        pdfNative: false,
        structuredOutput: true,
        tools: [],
        hostTools: true,
        streaming: true,
        reasoning: opts.reasoning ?? 'effort',
        fileMode: 'inline',
      },
    };
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}` } : {}),
      ...(this.opts.extraHeaders ?? {}),
    };
  }

  private missingKey(): boolean {
    return Boolean(this.opts.apiKeyRequired && !this.opts.apiKey);
  }

  async resolveLocality(force = false): Promise<void> {
    if (!force && this.localityResolvedAt && Date.now() - this.localityResolvedAt < 60_000) return;
    const locality = await resolveUrlLocality(this.baseUrl, this.opts.lookup);
    Object.assign(this.meta, {
      locality,
      destinationKey: originDestinationKey(this.baseUrl, locality),
    });
    this.localityResolvedAt = Date.now();
  }

  /** Why nothing may be sent there: plain http, to somewhere DNS does not put on the owner's own machines. */
  private async refusedTransport(): Promise<string | undefined> {
    if (new URL(this.baseUrl).protocol === 'https:') return undefined;
    await this.resolveLocality();
    return insecureTransport(this.baseUrl, this.meta.locality);
  }

  configured(): boolean {
    return !this.missingKey();
  }

  async status(opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    await this.resolveLocality(Boolean(opts.force));
    if (this.missingKey()) {
      return {
        available: false,
        detail: `Set ${this.opts.apiKeyEnv ?? 'the API key env var'} in .env to enable ${this.meta.label}`,
      };
    }
    const refused = await this.refusedTransport();
    if (refused) return { available: false, detail: refused };
    const fetcher = this.opts.fetch ?? fetch;
    const host = new URL(this.baseUrl).host;
    if (this.opts.discoverModels === false) {
      return {
        available: true,
        detail: `${host} (${this.meta.locality === 'local' ? 'on this machine' : `sends to ${this.meta.destination}`})`,
      };
    }
    try {
      const res = await fetcher(`${this.baseUrl}/models`, {
        method: 'GET',
        redirect: 'error',
        headers: this.opts.apiKey ? { authorization: `Bearer ${this.opts.apiKey}`, ...(this.opts.extraHeaders ?? {}) } : (this.opts.extraHeaders ?? {}),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        if (this.opts.models?.length && (res.status === 404 || res.status === 405)) {
          return { available: true, detail: `${host} (static model list)` };
        }
        return { available: false, detail: `${host} returned HTTP ${res.status}` };
      }
      const body = (await res.json()) as { data?: { id?: string; name?: string }[]; models?: { id?: string; name?: string }[] };
      const rawList = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : [];
      const parsed: ModelDescriptor[] = [];
      for (const item of rawList) {
        const id = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : '';
        if (!id || NON_CHAT_MODEL_RE.test(id)) continue;
        parsed.push({
          id,
          label: typeof item.name === 'string' && item.name ? item.name : id,
          vision: this.meta.capabilities.vision,
          pdfNative: false,
          structuredOutput: this.opts.structuredMode === 'prompt' ? 'prompt-repair' : this.opts.structuredMode === 'json_object' ? 'json-object' : 'native',
          reasoning: this.meta.capabilities.reasoning,
          ...(this.meta.capabilities.reasoning === 'effort' ? { efforts: [...EFFORTS] } : {}),
        });
      }
      if (parsed.length || opts.force) this.discoveredModels = parsed;
      return {
        available: true,
        detail: `${host}: ${parsed.length || this.opts.models?.length || 0} model(s) ready (${this.meta.locality === 'local' ? 'stays on this machine' : `sends to ${this.meta.destination}`})`,
      };
    } catch (err) {
      return { available: false, detail: `${host} is not reachable: ${(err as Error).message.slice(0, 180)}` };
    }
  }

  async listModels(opts: { force?: boolean } = {}): Promise<ModelDescriptor[]> {
    if (this.opts.models?.length) return this.opts.models;
    if ((!this.discoveredModels || opts.force) && !this.missingKey() && this.opts.discoverModels !== false) {
      await this.status(opts).catch(() => undefined);
    }
    return this.discoveredModels ?? [];
  }

  private async fetchWithRetry(fetcher: typeof fetch, url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) throw new Error('Cancelled');
      try {
        // Reject HTTP redirects (307/308) so authenticated/data-bearing POSTs never cross origins.
        const res = await fetcher(url, { ...init, redirect: 'error', ...(signal ? { signal } : {}) });
        if (!RETRYABLE_STATUS.has(res.status) || attempt === 2) return res;
        await res.text().catch(() => '');
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || attempt === 2) throw err;
      }
      const delayMs = 500 * 2 ** attempt;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Cancelled'));
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        timer.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    throw lastErr instanceof Error ? lastErr : new ProviderUnavailableError(`${this.meta.label} request failed`);
  }

  async run(req: UnifiedModelRequest): Promise<UnifiedModelResult> {
    if (this.missingKey()) {
      throw new ProviderUnavailableError(`${this.meta.label} requires ${this.opts.apiKeyEnv ?? 'an API key'} in .env.`);
    }
    const refused = await this.refusedTransport();
    if (refused) throw new ProviderUnavailableError(`${this.meta.label}: ${refused}`);
    const fetcher = req.fetch ?? this.opts.fetch ?? fetch;
    const ownedTemp = !req.scratchDir && Boolean(req.attachments?.some((a) => a.kind === 'pdf'));
    const scratchDir = req.scratchDir ?? (ownedTemp ? await mkdtemp(path.join(os.tmpdir(), 'ch-oai-')) : undefined);
    if (scratchDir) mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

    const sink = req.transcript;
    const started = Date.now();
    try {
      const userParts: Record<string, unknown>[] = [];
      const fileLog: { name?: string; mediaType?: string; bytes?: number; source?: unknown }[] = [];
      for (const att of req.attachments ?? []) {
        if (att.kind === 'text') {
          const text = att.data ? att.data.toString('utf8') : att.path ? await readFile(att.path, 'utf8') : '';
          userParts.push({ type: 'text', text });
          fileLog.push({ ...(att.name ? { name: att.name } : {}), mediaType: att.mediaType, bytes: Buffer.byteLength(text, 'utf8') });
        } else if (att.kind === 'pdf') {
          if (!att.path || !scratchDir) throw new ProviderFailedError('PDF attachment must be staged on disk for page rendering.');
          const pages = await renderPdfPages(att.path, scratchDir, req.run ? { run: req.run } : {});
          for (const [i, page] of pages.entries()) {
            const bytes = await readFile(page);
            userParts.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } });
            fileLog.push({ name: path.basename(page), mediaType: 'image/png', bytes: bytes.length, source: { ...(att.source ?? {}), page: i + 1 } });
          }
        } else {
          const bytes = att.data ?? (att.path ? await readFile(att.path) : undefined);
          if (!bytes) continue;
          const mime = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(att.mediaType) ? att.mediaType : 'image/png';
          userParts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } });
          fileLog.push({ ...(att.name ? { name: att.name } : att.path ? { name: path.basename(att.path) } : {}), mediaType: mime, bytes: bytes.length, ...(att.source ? { source: att.source } : {}) });
        }
      }

      const mode = this.opts.structuredMode ?? 'json_schema';
      const promptWithSchemaHint = (extraHint: boolean) =>
        req.schema && extraHint
          ? `${req.prompt}\n\nReturn ONLY a single valid JSON object matching this JSON Schema:\n${JSON.stringify(req.schema.schema)}`
          : req.prompt;

      const buildBody = (structured: 'json_schema' | 'json_object' | 'prompt', stream: boolean): Record<string, unknown> => {
        const parts = [...userParts, { type: 'text', text: promptWithSchemaHint(structured !== 'json_schema') }];
        const messages: Record<string, unknown>[] = [];
        if (req.systemPrompt) messages.push({ role: 'system', content: req.systemPrompt });
        for (const m of req.history ?? []) messages.push({ role: m.role, content: m.content });
        messages.push({ role: 'user', content: parts.length === 1 && parts[0]!.type === 'text' ? parts[0]!.text : parts });

        const body: Record<string, unknown> = {
          model: req.model,
          messages,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
          ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
        };
        if (this.meta.capabilities.reasoning === 'effort' && req.effort) {
          body.reasoning_effort = req.effort === 'max' || req.effort === 'xhigh' ? 'high' : req.effort;
        } else if (this.meta.capabilities.reasoning === 'toggle' && req.thinking !== undefined) {
          body.chat_template_kwargs = { enable_thinking: Boolean(req.thinking) };
        }
        if (req.schema) {
          if (structured === 'json_schema') {
            body.response_format = { type: 'json_schema', json_schema: { name: req.schema.name, strict: true, schema: req.schema.schema } };
          } else if (structured === 'json_object') {
            body.response_format = { type: 'json_object' };
          }
        }
        return body;
      };

      const wantStream = Boolean(req.onDelta);
      emitModelRequest(sink, this.meta, {
        model: req.model,
        ...(req.effort && this.meta.capabilities.reasoning === 'effort' ? { effort: req.effort } : {}),
        ...(req.thinking !== undefined && this.meta.capabilities.reasoning === 'toggle' ? { thinking: req.thinking } : {}),
        tools: [],
        systemPrompt: req.systemPrompt,
        prompt: req.prompt,
        ...(req.schema ? { schema: req.schema.schema } : {}),
        files: fileLog,
      });

      const timeoutSignal = req.timeoutMs ? AbortSignal.timeout(req.timeoutMs) : undefined;
      const combined = req.signal && timeoutSignal ? AbortSignal.any([req.signal, timeoutSignal]) : (req.signal ?? timeoutSignal);

      let res = await this.fetchWithRetry(
        fetcher,
        `${this.baseUrl}/chat/completions`,
        { method: 'POST', headers: this.headers(), body: JSON.stringify(buildBody(mode, wantStream)) },
        combined,
      );

      // Graceful downgrade from json_schema -> json_object when an endpoint doesn't support strict schemas.
      if (res.status === 400 && req.schema && mode === 'json_schema') {
        const errText = await res.text().catch(() => '');
        if (/response_format|json_schema|strict/i.test(errText)) {
          res = await this.fetchWithRetry(
            fetcher,
            `${this.baseUrl}/chat/completions`,
            { method: 'POST', headers: this.headers(), body: JSON.stringify(buildBody('json_object', wantStream)) },
            combined,
          );
        } else {
          throw new ProviderFailedError(`${this.meta.label} HTTP 400: ${errText.slice(0, 400)}`);
        }
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status >= 500 || res.status === 429) {
          throw new ProviderUnavailableError(`${this.meta.label} HTTP ${res.status}: ${errText.slice(0, 400)}`);
        }
        throw new ProviderFailedError(`${this.meta.label} HTTP ${res.status}: ${errText.slice(0, 400)}`);
      }

      let text = '';
      let reasoning = '';
      let modelUsed = req.model;
      let finishReason: string | null | undefined;
      let rawUsage: OpenAiChatResponse['usage'];

      const contentType = res.headers.get('content-type') ?? '';
      if (wantStream && contentType.includes('text/event-stream') && res.body) {
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const chunkRes = await reader.read();
          if (chunkRes.done) break;
          buf += dec.decode(chunkRes.value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            try {
              const chunk = JSON.parse(data) as OpenAiStreamChunk;
              if (chunk.model) modelUsed = chunk.model;
              if (chunk.usage) rawUsage = chunk.usage;
              const choice = chunk.choices?.[0];
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              const delta = choice?.delta;
              if (delta) {
                const r = delta.reasoning_content ?? delta.reasoning ?? '';
                const c = delta.content ?? '';
                if (r || c) {
                  reasoning += r;
                  text += c;
                  req.onDelta?.({ reasoning, content: text });
                }
              }
            } catch {
              // ignore malformed SSE keepalive frames
            }
          }
        }
      } else {
        const data = (await res.json()) as OpenAiChatResponse;
        if (data.model) modelUsed = data.model;
        rawUsage = data.usage;
        const choice = data.choices?.[0];
        finishReason = choice?.finish_reason;
        const msg = choice?.message;
        text = msg?.content ?? '';
        reasoning = msg?.reasoning_content ?? msg?.reasoning ?? '';
        if (req.onDelta && (text || reasoning)) req.onDelta({ reasoning, content: text });
      }

      emitModelInit(sink, { model: modelUsed, tools: [] });
      if (reasoning) emitModelThinking(sink, reasoning);

      if (finishReason === 'length') {
        throw new ProviderFailedError(`${this.meta.label} output was truncated at max_tokens.`);
      }
      if (finishReason === 'content_filter') {
        throw new ProviderFailedError(`${this.meta.label} declined to answer (content_filter).`);
      }

      let output: unknown;
      if (req.schema) {
        try {
          output = extractJsonFromText(text);
        } catch (err) {
          throw new ProviderFailedError(`${this.meta.label} returned invalid JSON: ${(err as Error).message}`);
        }
      }

      const usage =
        rawUsage && (rawUsage.prompt_tokens !== undefined || rawUsage.completion_tokens !== undefined)
          ? {
              ...(rawUsage.prompt_tokens !== undefined ? { inputTokens: rawUsage.prompt_tokens } : {}),
              ...(rawUsage.completion_tokens !== undefined ? { outputTokens: rawUsage.completion_tokens } : {}),
              ...(rawUsage.prompt_tokens_details?.cached_tokens !== undefined ? { cacheReadTokens: rawUsage.prompt_tokens_details.cached_tokens } : {}),
              ...(rawUsage.completion_tokens_details?.reasoning_tokens !== undefined ? { thinkingTokens: rawUsage.completion_tokens_details.reasoning_tokens } : {}),
            }
          : undefined;
      const durationMs = Date.now() - started;

      emitModelResult(sink, {
        subtype: 'success',
        model: modelUsed,
        ...(usage ? { usage } : {}),
        durationMs,
        turns: 1,
        ...(output !== undefined ? { structuredOutput: output } : { text }),
      });

      return {
        engine: this.meta.id,
        model: modelUsed,
        text: output !== undefined ? JSON.stringify(output) : text,
        ...(output !== undefined ? { output } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(usage ? { usage } : {}),
        durationMs,
        turns: 1,
      };
    } catch (err) {
      if (err instanceof ProviderFailedError || err instanceof ProviderUnavailableError) throw err;
      if (req.signal?.aborted || (err as Error).message === 'Cancelled') throw new Error('Cancelled');
      throw new ProviderUnavailableError(`${this.meta.label} request failed: ${(err as Error).message}`);
    } finally {
      if (ownedTemp && scratchDir) await rm(scratchDir, { recursive: true, force: true });
    }
  }
}
