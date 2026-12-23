// Anthropic Messages API driver (`anthropic`): serves document extraction, receipts, Ask, and
// no-tool JSON tasks through `@anthropic-ai/sdk` (with optional custom baseUrl for compatible gateways).

import { readFile } from 'node:fs/promises';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaContentBlockParam, BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ModelDescriptor, ProviderMeta } from '../../../shared/providers';
import { CLAUDE_MODELS, EFFORTS } from '../../../shared/tasks';
import { apiModelId } from '../../ingest/claude-api';
import { stopSignal } from '../../sessions';
import { insecureTransport, originDestinationKey, resolveUrlLocality, type LookupAllFn } from '../config';
import { ProviderFailedError, ProviderUnavailableError, type ModelProvider, type ProviderStatus, type UnifiedModelRequest, type UnifiedModelResult } from '../types';

const DEFAULT_PRICES_USD_PER_MTOK: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-4-5': [1, 5],
  'claude-fable-5-1': [10, 50],
};

export interface AnthropicDriverOptions {
  id?: string;
  label?: string;
  destination?: string;
  destinationKey?: string;
  locality?: 'local' | 'external';
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  serverSideFallback?: boolean;
  models?: ModelDescriptor[];
}

export class AnthropicApiProvider implements ModelProvider {
  readonly meta: ProviderMeta;
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string | undefined;
  private readonly serverSideFallback: boolean;
  private readonly customModels: ModelDescriptor[] | undefined;
  private readonly lookupFn: LookupAllFn | undefined;
  private localityResolvedAt = 0;

  constructor(opts: AnthropicDriverOptions & { lookup?: LookupAllFn } = {}) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl;
    this.serverSideFallback = opts.serverSideFallback ?? !opts.baseUrl;
    this.customModels = opts.models;
    this.lookupFn = opts.lookup;
    this.meta = {
      id: opts.id ?? 'claude-api',
      label: opts.label ?? 'Claude API',
      driver: 'anthropic',
      locality: opts.locality ?? 'external',
      destination: opts.destination ?? 'Anthropic',
      destinationKey: opts.destinationKey ?? 'anthropic',
      billing: 'metered',
      capabilities: {
        vision: true,
        pdfNative: true,
        structuredOutput: true,
        tools: [],
        hostTools: true,
        streaming: true,
        reasoning: 'effort',
        fileMode: 'inline',
      },
    };
  }

  async resolveLocality(force = false): Promise<void> {
    if (!this.baseUrl) return;
    if (!force && this.localityResolvedAt && Date.now() - this.localityResolvedAt < 60_000) return;
    const locality = await resolveUrlLocality(this.baseUrl, this.lookupFn);
    Object.assign(this.meta, {
      locality,
      destinationKey: originDestinationKey(this.baseUrl, locality),
    });
    this.localityResolvedAt = Date.now();
  }

  configured(): boolean {
    return Boolean(this.apiKey);
  }

  async status(opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    if (this.baseUrl) {
      await this.resolveLocality(Boolean(opts.force));
      const refused = insecureTransport(this.baseUrl, this.meta.locality);
      if (refused) return { available: false, detail: refused };
    }
    if (this.apiKey) {
      return { available: true, detail: this.baseUrl ? `Configured at ${new URL(this.baseUrl).host}` : 'ANTHROPIC_API_KEY is set' };
    }
    return { available: false, detail: 'Set ANTHROPIC_API_KEY in .env to enable' };
  }

  listModels(): Promise<ModelDescriptor[]> {
    if (this.customModels?.length) return Promise.resolve(this.customModels);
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
    if (!this.apiKey) throw new ProviderUnavailableError('No ANTHROPIC_API_KEY is set for the Claude API.');
    if (this.baseUrl && new URL(this.baseUrl).protocol !== 'https:') {
      await this.resolveLocality();
      const refused = insecureTransport(this.baseUrl, this.meta.locality);
      if (refused) throw new ProviderUnavailableError(`${this.meta.label}: ${refused}`);
    }
    const baseFetch = req.fetch ?? globalThis.fetch;
    // Reject HTTP redirects (307/308) so prompts and attachments never leave the approved origin.
    const safeFetch: typeof fetch = (input, init) => baseFetch(input, { ...init, redirect: 'error' });
    const client = new Anthropic({
      apiKey: this.apiKey,
      // Always pass explicit baseURL so ambient ANTHROPIC_BASE_URL env vars cannot silently redirect traffic.
      baseURL: this.baseUrl ?? 'https://api.anthropic.com',
      timeout: req.timeoutMs ?? 900_000,
      maxRetries: 2,
      fetch: safeFetch,
    });

    const content: BetaContentBlockParam[] = [];
    for (const att of req.attachments ?? []) {
      if (att.kind === 'text') {
        const text = att.data ? att.data.toString('utf8') : att.path ? await readFile(att.path, 'utf8') : '';
        content.push({ type: 'document', source: { type: 'text', media_type: 'text/plain', data: text } });
      } else if (att.kind === 'pdf') {
        const data = (att.data ?? (att.path ? await readFile(att.path) : Buffer.alloc(0))).toString('base64');
        content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
      } else {
        const data = (att.data ?? (att.path ? await readFile(att.path) : Buffer.alloc(0))).toString('base64');
        const mediaType = (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(att.mediaType) ? att.mediaType : 'image/png') as
          | 'image/png'
          | 'image/jpeg'
          | 'image/gif'
          | 'image/webp';
        content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
      }
    }
    content.push({ type: 'text', text: req.prompt });

    const messages: BetaMessageParam[] = [
      ...(req.history ?? []).map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content },
    ];

    const model = apiModelId(req.model);
    const effort = req.effort ?? 'high';
    const started = Date.now();
    const params = {
      model,
      max_tokens: req.maxTokens ?? 64_000,
      ...(this.serverSideFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      system: req.systemPrompt,
      output_config: {
        effort,
        ...(req.schema ? { format: { type: 'json_schema' as const, schema: req.schema.schema } } : {}),
      },
      messages,
    };

    const sink = req.transcript;
    sink?.write({
      type: 'finance.request',
      engine: this.meta.id,
      providerLabel: this.meta.label,
      destination: this.meta.destination,
      model: req.model,
      effort,
      tools: [],
      systemPrompt: req.systemPrompt,
      prompt: req.prompt,
      ...(req.schema ? { schema: req.schema.schema } : {}),
      files: (req.attachments ?? []).map((f) => ({ name: f.name ?? f.path?.split('/').pop(), mediaType: f.mediaType })),
      request: params,
    });

    const stream = client.beta.messages.stream(params, { signal: stopSignal(req.signal, sink) });
    let streamedText = '';
    if (sink || req.onDelta) {
      stream.on('streamEvent', (e) => {
        if (e.type === 'message_start') sink?.write({ type: 'system', subtype: 'init', model: e.message.model, id: e.message.id });
        if (req.onDelta && e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
          streamedText += e.delta.text;
          req.onDelta({ reasoning: '', content: streamedText });
        }
      });
      stream.on('contentBlock', (block) => sink?.write({ type: 'finance.content_block', block }));
    }

    let message: Awaited<ReturnType<typeof stream.finalMessage>>;
    try {
      message = await stream.finalMessage();
    } catch (err) {
      const msg = (err as Error).message;
      sink?.write({ type: 'finance.api_error', error: msg.slice(0, 2000) });
      if (req.signal?.aborted || /abort|cancel/i.test(msg)) throw err;
      throw new ProviderUnavailableError(`${this.meta.label} request failed: ${msg.slice(0, 300)}`);
    }

    sink?.write({ type: 'assistant', message });
    if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
      sink?.write({ type: 'result', subtype: message.stop_reason, model: message.model, stop_reason: message.stop_reason, usage: message.usage });
    }
    if (message.stop_reason === 'refusal') {
      throw new ProviderFailedError(`Claude declined to process this request${message.stop_details?.category ? ` (${message.stop_details.category})` : ''}.`);
    }
    if (message.stop_reason === 'max_tokens') {
      throw new ProviderFailedError('The document produced more output than one request allows. Split it into smaller files and import them separately.');
    }

    const text = message.content
      .filter((b): b is Extract<(typeof message.content)[number], { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('');

    let output: unknown;
    if (req.schema) {
      try {
        output = JSON.parse(text);
      } catch {
        throw new ProviderFailedError('Claude returned output that was not valid JSON.');
      }
    }

    const usage = message.usage;
    const [pin, pout] = DEFAULT_PRICES_USD_PER_MTOK[message.model] ?? DEFAULT_PRICES_USD_PER_MTOK[model] ?? [0, 0];
    const costUsd = ((usage.input_tokens ?? 0) * pin + (usage.output_tokens ?? 0) * pout) / 1_000_000;
    const durationMs = Date.now() - started;
    sink?.write({ type: 'result', subtype: 'success', model: message.model, stop_reason: message.stop_reason, usage, total_cost_usd: costUsd, duration_ms: durationMs, num_turns: 1 });

    return {
      engine: this.meta.id,
      text,
      ...(output !== undefined ? { output } : {}),
      model: message.model,
      usage: {
        ...(usage.input_tokens !== undefined ? { inputTokens: usage.input_tokens } : {}),
        ...(usage.output_tokens !== undefined ? { outputTokens: usage.output_tokens } : {}),
        ...(usage.cache_read_input_tokens ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
      },
      costUsd,
      durationMs,
      turns: 1,
    };
  }
}
