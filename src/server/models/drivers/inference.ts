// Local model service driver (`inference`): wraps src/server/inference.ts behind ModelProvider.
// Preserves single-slot GPU queueing, X-Inference-Priority, /health GPU-lease reporting, 12h retry
// waits, PDF->PNG rendering at 150 dpi, and full inference provenance.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelDescriptor, ProviderMeta } from '../../../shared/providers';
import { INFERENCE_ALIASES, TASKS } from '../../../shared/tasks';
import { chat, inferenceHealth, SERVING_STATES, type ContentPart, type InferenceConfig } from '../../inference';
import { renderPdfPages } from '../../ingest/inference-read';
import { classifyUrlLocality, insecureTransport, originDestinationKey, resolveUrlLocality, type LookupAllFn } from '../config';
import { ProviderUnavailableError, type ModelProvider, type ProviderStatus, type UnifiedModelRequest, type UnifiedModelResult } from '../types';

const LOCALITY_TTL_MS = 60_000;

export class LocalInferenceProvider implements ModelProvider {
  readonly meta: ProviderMeta;
  private readonly cfg: InferenceConfig | undefined;
  private readonly invalidReason: string | undefined;
  private readonly lookupFn: LookupAllFn | undefined;
  private localityResolvedAt = 0;

  constructor(cfg: InferenceConfig | undefined, opts: { lookup?: LookupAllFn } = {}) {
    this.lookupFn = opts.lookup;
    let validCfg = cfg;
    let invalidReason: string | undefined;
    let locality: 'local' | 'external' = 'local';
    let destination = 'this machine';
    let destinationKey = 'local';
    if (cfg?.baseUrl) {
      try {
        locality = classifyUrlLocality(cfg.baseUrl);
        if (locality === 'external') {
          const host = new URL(cfg.baseUrl).host.toLowerCase();
          destination = host;
          destinationKey = originDestinationKey(cfg.baseUrl, 'external');
        }
      } catch (err) {
        validCfg = undefined;
        invalidReason = (err as Error).message;
        locality = 'external';
        destination = 'invalid endpoint';
        destinationKey = 'origin:invalid';
      }
    }
    this.cfg = validCfg;
    this.invalidReason = invalidReason;
    this.meta = {
      id: 'inference',
      label: locality === 'local' ? 'Local model (this machine)' : `Inference service (${destination})`,
      driver: 'openai-compat',
      locality,
      destination,
      destinationKey,
      billing: locality === 'local' ? 'local' : 'metered',
      capabilities: {
        vision: true,
        pdfNative: false,
        structuredOutput: true,
        tools: [],
        hostTools: true,
        streaming: true,
        reasoning: 'toggle',
        fileMode: 'inline',
      },
    };
  }

  private applyLocality(locality: 'local' | 'external'): void {
    if (!this.cfg) return;
    const host = new URL(this.cfg.baseUrl).host.toLowerCase();
    const destination = locality === 'local' ? 'this machine' : host;
    const destinationKey = originDestinationKey(this.cfg.baseUrl, locality);
    Object.assign(this.meta, {
      label: locality === 'local' ? 'Local model (this machine)' : `Inference service (${destination})`,
      locality,
      destination,
      destinationKey,
      billing: locality === 'local' ? 'local' : 'metered',
    });
  }

  async resolveLocality(force = false): Promise<void> {
    if (!this.cfg) return;
    if (!force && this.localityResolvedAt && Date.now() - this.localityResolvedAt < LOCALITY_TTL_MS) return;
    const locality = await resolveUrlLocality(this.cfg.baseUrl, this.lookupFn);
    this.applyLocality(locality);
    this.localityResolvedAt = Date.now();
  }

  /** Why nothing may be sent there: plain http, to somewhere DNS does not put on the owner's own machines. */
  private async refusedTransport(): Promise<string | undefined> {
    if (!this.cfg || new URL(this.cfg.baseUrl).protocol === 'https:') return undefined;
    await this.resolveLocality();
    const why = insecureTransport(this.cfg.baseUrl, this.meta.locality);
    return why && `INFERENCE_BASE_URL is refused: ${why}`;
  }

  configured(): boolean {
    return Boolean(this.cfg);
  }

  async status(opts: { force?: boolean } = {}): Promise<ProviderStatus> {
    if (!this.cfg) {
      return {
        available: false,
        detail: this.invalidReason
          ? `Invalid INFERENCE_BASE_URL: ${this.invalidReason}`
          : 'Set INFERENCE_BASE_URL and INFERENCE_API_KEY in .env to use the local model service',
      };
    }
    await this.resolveLocality(Boolean(opts.force));
    // Before the health check, which sends the key.
    const refused = await this.refusedTransport();
    if (refused) return { available: false, detail: refused };
    const health = await inferenceHealth(this.cfg, this.lookupFn ? { lookup: this.lookupFn } : {});
    if (!health) {
      return { available: false, detail: `${new URL(this.cfg.baseUrl).host} is not answering; work for it waits until it does` };
    }
    const lease = health.gpu?.lease;
    const leased = lease && lease.state !== 'none' ? `; its GPU is lent out${lease.until ? ` until ${lease.until.slice(11, 16)}` : ''}, so work queues` : '';
    const ready = Object.entries(health.aliases)
      .filter(([, a]) => SERVING_STATES.has(a.state))
      .map(([id]) => id);
    return {
      available: ready.length > 0,
      detail: `${new URL(this.cfg.baseUrl).host}: ${health.status}${health.gpu?.resident ? `, GPU holds ${health.gpu.resident}` : ''}${leased}${this.meta.locality === 'local' ? ' (on this machine; nothing leaves it)' : ''}`,
      health,
    };
  }

  listModels(): Promise<ModelDescriptor[]> {
    return Promise.resolve(
      INFERENCE_ALIASES.map((a) => ({
        id: a.id,
        label: a.label,
        vision: a.vision,
        pdfNative: false,
        structuredOutput: 'native',
        reasoning: 'toggle',
        ...(a.swapsGpu ? { swapsGpu: true } : {}),
        ...(a.short ? { short: true } : {}),
      })),
    );
  }

  async run(req: UnifiedModelRequest): Promise<UnifiedModelResult> {
    if (!this.cfg) {
      throw new ProviderUnavailableError(
        this.invalidReason
          ? `Invalid INFERENCE_BASE_URL: ${this.invalidReason}`
          : 'The local model service is not set up here.',
      );
    }
    const refused = await this.refusedTransport();
    if (refused) throw new ProviderUnavailableError(refused);
    const def = TASKS[req.task];
    const content: ContentPart[] = [];
    for (const att of req.attachments ?? []) {
      if (att.kind === 'text') {
        const text = att.data ? att.data.toString('utf8') : att.path ? await readFile(att.path, 'utf8') : '';
        content.push({ type: 'text', text });
      } else if (att.kind === 'pdf') {
        if (!att.path || !req.scratchDir) throw new Error('Rendering PDF pages for the local model requires a staged file and scratch directory.');
        const pages = await renderPdfPages(att.path, req.scratchDir, req.run ? { run: req.run } : {});
        for (const [i, page] of pages.entries()) {
          content.push({
            type: 'image',
            mediaType: 'image/png',
            data: await readFile(page),
            name: path.basename(page),
            source: { ...(att.source ?? {}), page: i + 1 },
          });
        }
      } else {
        const data = att.data ?? (att.path ? await readFile(att.path) : undefined);
        if (!data) continue;
        content.push({
          type: 'image',
          mediaType: att.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          data,
          ...(att.name ? { name: att.name } : att.path ? { name: path.basename(att.path) } : {}),
          ...(att.source ? { source: att.source } : {}),
        });
      }
    }
    content.push({ type: 'text', text: req.prompt });

    const res = await chat(this.cfg, {
      alias: req.model,
      system: req.systemPrompt,
      ...(req.history?.length ? { history: req.history } : {}),
      content,
      ...(req.schema ? { schema: req.schema } : {}),
      thinking: Boolean(req.thinking),
      maxTokens: req.maxTokens ?? def.maxTokens,
      priority: req.priority ?? def.priority,
      runMinutes: req.runMinutes ?? def.runMinutes,
      ...(req.waitUpToMs !== undefined ? { waitUpToMs: req.waitUpToMs } : {}),
      signal: req.signal,
      transcript: req.transcript,
      onWait: req.onWait,
      onDelta: req.onDelta,
      describe: req.describe ?? { model: req.model, systemPrompt: req.systemPrompt, prompt: req.prompt, ...(req.schema ? { schema: req.schema.schema } : {}) },
      ...(req.fetch ? { fetch: req.fetch } : {}),
    });

    return {
      engine: this.meta.id,
      text: res.text,
      ...(res.output !== undefined ? { output: res.output } : {}),
      ...(res.reasoning ? { reasoning: res.reasoning } : {}),
      model: res.provenance.modelId ?? req.model,
      usage: {
        ...(res.usage.promptTokens !== undefined ? { inputTokens: res.usage.promptTokens } : {}),
        ...(res.usage.completionTokens !== undefined ? { outputTokens: res.usage.completionTokens } : {}),
      },
      durationMs: res.durationMs,
      inference: res.provenance,
      provenanceFull: res.provenanceFull,
    };
  }
}
