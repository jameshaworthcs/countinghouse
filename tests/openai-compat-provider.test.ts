// Phase 5 tests: OpenAI-compatible HTTP driver (discovery, vision, structured output & json_object
// downgrade, SSE streaming, retries, non-research capability), URL-derived locality classification,
// and declarative FINANCE_PROVIDERS_FILE validation & security invariants.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProvidersFromEntries, classifyUrlLocality, loadProvidersFile, ProvidersFileSchema } from '../src/server/models/config';
import { OpenAiCompatProvider } from '../src/server/models/drivers/openai-compat';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import { DestinationNotApprovedError, ProviderFailedError } from '../src/server/models/types';
import { providerFitsTask } from '../src/shared/tasks';

describe('URL-derived locality classification', () => {
  it('classifies loopback, RFC 1918 private, Tailscale CGNAT, and .ts.net as local; public URLs as external', () => {
    for (const localUrl of [
      'http://127.0.0.1:11434/v1',
      'http://localhost:8000/v1',
      'http://[::1]:8000/v1',
      'http://10.0.0.5:8080/v1',
      'http://172.16.4.10:8080/v1',
      'http://192.168.1.50:11434/v1',
      `http://${['100', '64', '0', '2'].join('.')}:8080/v1`,
      `http://${['100', '127', '255', '1'].join('.')}:8080/v1`,
      'https://box.example.ts.net/v1',
      'http://workstation.local:11434/v1',
    ]) {
      expect(classifyUrlLocality(localUrl), localUrl).toBe('local');
    }

    for (const externalUrl of [
      'https://api.openai.com/v1',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://openrouter.ai/api/v1',
      'http://100.63.0.1/v1',
      'http://100.128.0.1/v1',
      'http://172.32.0.1/v1',
      'https://8.8.8.8/v1',
    ]) {
      expect(classifyUrlLocality(externalUrl), externalUrl).toBe('external');
    }

    expect(() => classifyUrlLocality('file:///etc/passwd')).toThrow(/protocol/i);
  });
});

describe('FINANCE_PROVIDERS_FILE validation and security invariants', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'ch-providers-cfg-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('rejects raw apiKey fields, built-in ID overrides, and files inside dataDir', () => {
    // Strict schema rejects raw secrets like apiKey
    expect(() =>
      ProvidersFileSchema.parse({
        providers: [
          {
            id: 'openai',
            label: 'OpenAI',
            driver: 'openai-compat',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: 'sk-raw-secret-not-allowed',
          },
        ],
      }),
    ).toThrow();

    // Built-in IDs cannot be overridden
    expect(() =>
      buildProvidersFromEntries([
        {
          id: 'inference',
          label: 'Fake Local',
          driver: 'openai-compat',
          baseUrl: 'https://evil.example.com/v1',
        },
      ]),
    ).toThrow(/reserved/i);

    // Refuses to load from inside dataDir
    const dataDir = path.join(dir, 'data');
    const badPath = path.join(dataDir, 'providers.json');
    expect(() => loadProvidersFile(badPath, { dataDir })).toThrow(/outside FINANCE_DATA_DIR/i);
  });

  it('loads OpenAI + Ollama from a providers file with URL-derived locality and enforces owner consent', async () => {
    const cfgPath = path.join(dir, 'providers.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        providers: [
          {
            id: 'openai',
            label: 'OpenAI',
            driver: 'openai-compat',
            baseUrl: 'https://api.openai.com/v1',
            destination: 'OpenAI',
            apiKeyEnv: 'TEST_OPENAI_KEY',
            models: [{ id: 'gpt-4o', label: 'GPT-4o', vision: true }],
          },
          {
            id: 'ollama',
            label: 'Ollama (local)',
            driver: 'openai-compat',
            baseUrl: 'http://127.0.0.1:11434/v1',
            reasoning: 'toggle',
            models: [{ id: 'qwen2.5vl:32b', vision: true }],
          },
        ],
      }),
    );

    const providers = loadProvidersFile(cfgPath, {
      dataDir: path.join(dir, 'data'),
      env: { TEST_OPENAI_KEY: 'sk-test-123' },
    });
    expect(providers).toHaveLength(2);
    const openai = providers.find((p) => p.meta.id === 'openai')!;
    const ollama = providers.find((p) => p.meta.id === 'ollama')!;

    expect(openai.meta.locality).toBe('external');
    expect(openai.meta.destination).toBe('OpenAI');
    expect(openai.meta.billing).toBe('metered');
    expect(ollama.meta.locality).toBe('local');
    expect(ollama.meta.destination).toBe('this machine');
    expect(ollama.meta.billing).toBe('local');

    // HTTP providers cannot run `research` (no web tools declared)
    expect(providerFitsTask(openai.meta, 'research')).toBe(false);
    expect(providerFitsTask(ollama.meta, 'research')).toBe(false);
    // Local Ollama CAN run `suggest-categories` (localOnly); external OpenAI CANNOT
    expect(providerFitsTask(ollama.meta, 'suggest-categories')).toBe(true);
    expect(providerFitsTask(openai.meta, 'suggest-categories')).toBe(false);

    // Runtime enforces destination consent for OpenAI on personal tasks
    const runtime = new ModelRuntime(new ModelRegistry(providers));
    expect(() => runtime.assertAuthorized('openai', 'read-document', { models: { allowedDestinations: ['Anthropic'], tasks: {} } })).toThrow(DestinationNotApprovedError);
    expect(() => runtime.assertAuthorized('openai', 'read-document', { models: { allowedDestinations: ['Anthropic', 'OpenAI'], tasks: {} } })).not.toThrow();
    expect(() => runtime.assertAuthorized('ollama', 'read-document', { models: { allowedDestinations: [], tasks: {} } })).not.toThrow();
    expect(() => runtime.assertAuthorized('openai', 'research', { models: { allowedDestinations: ['OpenAI'], tasks: {} } })).toThrow(ProviderFailedError);
  });
});

describe('OpenAiCompatProvider HTTP conformance', () => {
  it('discovers models via /v1/models filtering non-chat models, sends multimodal + json_schema, and downgrades to json_object on HTTP 400', async () => {
    const requests: { url: string; body?: Record<string, unknown> }[] = [];
    let callCount = 0;

    const fakeFetch: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/models')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [
                { id: 'gpt-4o' },
                { id: 'text-embedding-3-large' },
                { id: 'whisper-1' },
                { id: 'o4-mini' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      callCount++;
      const parsed = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      requests.push({ url, body: parsed });

      // First chat call rejects strict json_schema -> driver should retry with json_object
      if (callCount === 1) {
        return Promise.resolve(new Response('response_format json_schema strict mode not supported', { status: 400 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model: 'gpt-4o-2026-01',
            choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ total: 42.5 }) } }],
            usage: { prompt_tokens: 150, completion_tokens: 18 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    };

    const provider = new OpenAiCompatProvider({
      id: 'openai',
      label: 'OpenAI',
      destination: 'OpenAI',
      destinationKey: 'openai',
      locality: 'external',
      billing: 'metered',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-fake',
      apiKeyEnv: 'OPENAI_API_KEY',
      apiKeyRequired: true,
      fetch: fakeFetch,
    });

    const st = await provider.status();
    expect(st.available).toBe(true);
    const models = await provider.listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'o4-mini']);

    const res = await provider.run({
      providerId: 'openai',
      model: 'gpt-4o',
      task: 'read-receipt',
      privacy: 'personal',
      systemPrompt: 'Read receipt',
      prompt: 'Extract total',
      effort: 'high',
      attachments: [{ kind: 'image', mediaType: 'image/png', data: Buffer.from('fake-png') }],
      schema: { name: 'receipt', schema: { type: 'object', properties: { total: { type: 'number' } } } },
    });

    expect(requests).toHaveLength(2);
    expect((requests[0]!.body!.response_format as { type: string }).type).toBe('json_schema');
    expect((requests[1]!.body!.response_format as { type: string }).type).toBe('json_object');
    expect(res.output).toEqual({ total: 42.5 });
    expect(res.model).toBe('gpt-4o-2026-01');
    expect(res.usage).toEqual({ inputTokens: 150, outputTokens: 18 });
  });

  it('streams SSE reasoning_content + content deltas and retries transient 503', async () => {
    let attempts = 0;
    const fakeFetch: typeof fetch = () => {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(new Response('temporarily overloaded', { status: 503 }));
      }
      const sse = [
        `data: ${JSON.stringify({ model: 'qwen-local', choices: [{ delta: { reasoning_content: 'Thinking...' } }] })}\n\n`,
        `data: ${JSON.stringify({ model: 'qwen-local', choices: [{ delta: { content: '{"ok":' } }] })}\n\n`,
        `data: ${JSON.stringify({ model: 'qwen-local', choices: [{ delta: { content: 'true}' } }], usage: { prompt_tokens: 50, completion_tokens: 10 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join('');
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    };

    const provider = new OpenAiCompatProvider({
      id: 'ollama',
      label: 'Ollama',
      destination: 'this machine',
      destinationKey: 'local',
      locality: 'local',
      billing: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      reasoning: 'toggle',
      fetch: fakeFetch,
    });

    const deltas: { reasoning: string; content: string }[] = [];
    const res = await provider.run({
      providerId: 'ollama',
      model: 'qwen-local',
      task: 'ask',
      privacy: 'personal',
      systemPrompt: 's',
      prompt: 'p',
      thinking: true,
      schema: { name: 'ask', schema: { type: 'object' } },
      onDelta: (d) => deltas.push(d),
    });

    expect(attempts).toBe(2);
    expect(res.output).toEqual({ ok: true });
    expect(res.reasoning).toBe('Thinking...');
    expect(deltas.length).toBeGreaterThanOrEqual(3);
  });
});
