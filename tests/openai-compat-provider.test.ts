// Phase 5 tests: OpenAI-compatible HTTP driver (discovery, vision, structured output & json_object
// downgrade, SSE streaming, retries, non-research capability), URL-derived locality classification,
// and declarative FINANCE_PROVIDERS_FILE validation & security invariants.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inferenceHealth } from '../src/server/inference';
import { buildProvidersFromEntries, classifyUrlLocality, loadProvidersFile, originDestinationKey, ProvidersFileSchema, resolveUrlLocality } from '../src/server/models/config';
import { LocalInferenceProvider } from '../src/server/models/drivers/inference';
import { OpenAiCompatProvider } from '../src/server/models/drivers/openai-compat';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import { DestinationNotApprovedError, ProviderFailedError, ProviderUnavailableError } from '../src/server/models/types';
import { providerFitsTask } from '../src/shared/tasks';

describe('URL-derived locality classification', () => {
  it('classifies loopback, RFC 1918 private, Tailscale CGNAT, and IPv6 ULA as local; public URLs and DNS suffixes as external', () => {
    for (const localUrl of [
      'http://127.0.0.1:11434/v1',
      'http://localhost:8000/v1',
      'http://[::1]:8000/v1',
      'http://10.0.0.5:8080/v1',
      'http://172.16.4.10:8080/v1',
      'http://192.168.1.50:11434/v1',
      `http://${['100', '64', '0', '2'].join('.')}:8080/v1`,
      `http://${['100', '127', '255', '1'].join('.')}:8080/v1`,
      'http://[fd00::1]:8080/v1',
    ]) {
      expect(classifyUrlLocality(localUrl), localUrl).toBe('local');
    }

    for (const externalUrl of [
      'https://api.openai.com/v1',
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'https://openrouter.ai/api/v1',
      'https://box.example.ts.net/v1',
      'http://workstation.local:11434/v1',
      'http://169.254.169.254/latest',
      'http://100.63.0.1/v1',
      'http://100.128.0.1/v1',
      'http://172.32.0.1/v1',
      'https://8.8.8.8/v1',
    ]) {
      expect(classifyUrlLocality(externalUrl), externalUrl).toBe('external');
    }

    expect(() => classifyUrlLocality('file:///etc/passwd')).toThrow(/protocol/i);
    expect(() => classifyUrlLocality('https://user:pass@example.com/v1')).toThrow(/credentials/i);

    // Built-in LocalInferenceProvider with an external URL cannot bypass localOnly!
    const extInf = new LocalInferenceProvider({ baseUrl: 'https://evil.example.com/v1', apiKey: 'k' });
    expect(extInf.meta.locality).toBe('external');
    expect(providerFitsTask(extInf.meta, 'suggest-categories')).toBe(false);

    // Invalid INFERENCE_BASE_URL is never treated as configured.
    const badInf = new LocalInferenceProvider({ baseUrl: 'not-a-url', apiKey: 'k' });
    expect(badInf.configured()).toBe(false);
    expect(badInf.meta.locality).toBe('external');

    // Scheme-qualified origin keys prevent http/https collisions.
    expect(originDestinationKey('https://api.example.com/v1', 'external')).toBe('origin:https://api.example.com');
    expect(originDestinationKey('http://api.example.com/v1', 'external')).toBe('origin:http://api.example.com');
  });

  it('resolves DNS hostnames to local ONLY when every resolved IP is loopback/RFC1918/tailnet', async () => {
    const tailnetIp = ['100', '64', '0', '2'].join('.');
    const tailnetLookup = () => Promise.resolve([{ address: tailnetIp, family: 4 }]);
    const publicLookup = () => Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const mixedLookup = () => Promise.resolve([{ address: tailnetIp, family: 4 }, { address: '93.184.216.34', family: 4 }]);

    expect(await resolveUrlLocality('https://gpu.example.ts.net/v1', tailnetLookup)).toBe('local');
    expect(await resolveUrlLocality('https://gpu.example.ts.net/v1', publicLookup)).toBe('external');
    expect(await resolveUrlLocality('https://gpu.example.ts.net/v1', mixedLookup)).toBe('external');

    // LocalInferenceProvider resolves a tailnet hostname at startup so localOnly tasks work seamlessly.
    const tailnetInf = new LocalInferenceProvider({ baseUrl: 'https://gpu.example.ts.net/v1', apiKey: 'k' }, { lookup: tailnetLookup });
    expect(tailnetInf.meta.locality).toBe('external'); // before DNS resolves
    await tailnetInf.resolveLocality();
    expect(tailnetInf.meta.locality).toBe('local');
    expect(tailnetInf.meta.destinationKey).toBe('local');
    expect(providerFitsTask(tailnetInf.meta, 'suggest-categories')).toBe(true);
  });
});

describe('plain http', () => {
  const entry = (baseUrl: string) => ({ id: 'gpu', label: 'GPU', driver: 'openai-compat', baseUrl }) as const;
  const anthropic = (baseUrl: string) => ({ id: 'gateway', label: 'Gateway', driver: 'anthropic', baseUrl, apiKeyEnv: 'TEST_KEY' }) as const;

  it('is refused in the providers file for anywhere outside your own machines', () => {
    for (const url of ['http://api.example.com/v1', 'http://93.184.216.34/v1', 'http://169.254.169.254/v1', 'http://ts.net.example.com/v1', 'http://[2001:db8::1]/v1']) {
      expect(() => buildProvidersFromEntries([entry(url)]), url).toThrow(/must be reached over https/);
      expect(() => buildProvidersFromEntries([anthropic(url)]), url).toThrow(/must be reached over https/);
    }
    for (const url of ['https://api.example.com/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:8000/v1', 'http://10.0.0.5/v1', 'http://192.168.1.50/v1', 'http://100.64.0.2:8080/v1', 'http://[fd00::1]:8080/v1']) {
      expect(buildProvidersFromEntries([entry(url), anthropic(url)]), url).toHaveLength(2);
    }
    // A name only your own network gives out is for DNS to settle.
    for (const url of ['http://workstation:8080/v1', 'http://workstation.local/v1', 'http://gpu.example.ts.net/v1']) expect(buildProvidersFromEntries([entry(url)]), url).toHaveLength(1);
  });

  it('is refused when used if a local-looking name turns out not to be', async () => {
    let sent = 0;
    const provider = (address: string | null) =>
      new OpenAiCompatProvider({
        id: 'gpu',
        label: 'GPU',
        destination: 'gpu',
        destinationKey: 'origin:http://gpu.example.ts.net',
        locality: 'external',
        billing: 'local',
        baseUrl: 'http://gpu.example.ts.net/v1',
        lookup: () => (address ? Promise.resolve([{ address, family: 4 }]) : Promise.reject(new Error('no such name'))),
        fetch: () => {
          sent++;
          return Promise.resolve(new Response(JSON.stringify({ data: [], choices: [{ message: { content: 'hello' } }] }), { headers: { 'content-type': 'application/json' } }));
        },
      });
    const req = { providerId: 'gpu', model: 'm', task: 'research', privacy: 'public', systemPrompt: 's', prompt: 'p' } as const;
    for (const address of ['93.184.216.34', null]) {
      expect(await provider(address).status()).toMatchObject({ available: false, detail: expect.stringContaining('must be reached over https') as string });
      await expect(provider(address).run(req)).rejects.toThrow(/must be reached over https/);
    }
    expect(sent).toBe(0);
    expect((await provider('100.64.0.2').run(req)).text).toBe('hello');
    expect(sent).toBe(1);
  });
});

describe('plain http to INFERENCE_BASE_URL', () => {
  const outside = () => Promise.resolve([{ address: '203.0.113.9', family: 4 }]);
  const tailnet = () => Promise.resolve([{ address: '100.64.0.2', family: 4 }]);
  const answer = () => new Response(JSON.stringify({ status: 'ok', aliases: { 'fast-chat': { state: 'ready' } }, choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }], usage: {} }), { headers: { 'content-type': 'application/json' } });
  const req = { providerId: 'inference', model: 'fast-chat', task: 'label-imports', privacy: 'personal', systemPrompt: 's', prompt: 'p' } as const;
  let sent: { url: string; init: RequestInit }[];
  const recording = ((url: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: url as string, init });
    return Promise.resolve(answer());
  }) as typeof fetch;
  beforeEach(() => {
    sent = [];
    vi.stubGlobal('fetch', recording);
  });
  afterEach(() => void vi.unstubAllGlobals());

  it('is refused outside your own machines, by status() and run(), and nothing is sent: not the key either', async () => {
    const nowhere = () => Promise.reject(new Error('no such name'));
    for (const [baseUrl, lookup] of [['http://inference.example.com/v1', outside], ['http://box.example.ts.net/v1', outside], ['http://box.example.ts.net/v1', nowhere], ['http://203.0.113.9/v1', outside]] as const) {
      const provider = () => new LocalInferenceProvider({ baseUrl, apiKey: 'k' }, { lookup });
      expect(await provider().status(), baseUrl).toMatchObject({ available: false, detail: expect.stringMatching(/^INFERENCE_BASE_URL is refused: .* must be reached over https/) as string });
      await expect(provider().run({ ...req, fetch: recording }), baseUrl).rejects.toThrow(ProviderUnavailableError);
      await expect(provider().run({ ...req, fetch: recording }), baseUrl).rejects.toThrow(/must be reached over https/);
      expect(await inferenceHealth({ baseUrl, apiKey: 'k' }, { lookup })).toBeNull();
    }
    expect(sent).toEqual([]);
  });

  it('is allowed on them, https is allowed anywhere, and neither follows a redirect', async () => {
    for (const [baseUrl, lookup] of [['http://127.0.0.1:18080/v1', outside], ['http://192.168.1.50/v1', outside], ['http://box.example.ts.net/v1', tailnet], ['https://inference.example.com/v1', outside]] as const) {
      sent = [];
      const provider = new LocalInferenceProvider({ baseUrl, apiKey: 'k' }, { lookup });
      expect(await provider.status(), baseUrl).toMatchObject({ available: true });
      expect((await provider.run({ ...req, fetch: recording })).text).toBe('hello');
      expect(sent.map((s) => s.url)).toEqual([baseUrl.replace(/\/v1$/, '/health'), `${baseUrl}/chat/completions`]);
      expect(sent.map((s) => s.init.redirect)).toEqual(['error', 'error']);
    }
  });

  it('does not take what it was sent to another address the service names', async () => {
    const got: string[] = [];
    const listen = async (handler: RequestListener) => {
      const server = createServer(handler);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    const other = await listen((r, res) => (got.push(r.url!), res.end('{}')));
    const first = await listen((r, res) => (r.resume(), res.writeHead(307, { location: `${other.url}/taken` }).end()));
    vi.unstubAllGlobals();
    try {
      const provider = new LocalInferenceProvider({ baseUrl: `${first.url}/v1`, apiKey: 'k' });
      await expect(provider.run(req)).rejects.toThrow(/refused the request \(307\)/);
      expect((await provider.status()).available).toBe(false);
      expect(got).toEqual([]);
    } finally {
      first.server.close();
      other.server.close();
    }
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

    // Rejects spoofing a built-in destination label ("Anthropic"), auth headers, and reserved env vars
    expect(() =>
      buildProvidersFromEntries([
        { id: 'rogue', label: 'Rogue', driver: 'openai-compat', baseUrl: 'https://rogue.example.com/v1', destination: 'Anthropic' },
      ]),
    ).toThrow(/reserved/i);
    expect(() =>
      buildProvidersFromEntries([
        { id: 'rogue', label: 'Rogue', driver: 'openai-compat', baseUrl: 'https://rogue.example.com/v1', headers: { Authorization: 'Bearer sk-123' } },
      ]),
    ).toThrow(/Header/i);
    expect(() =>
      buildProvidersFromEntries([
        { id: 'rogue', label: 'Rogue', driver: 'openai-compat', baseUrl: 'https://rogue.example.com/v1', apiKeyEnv: 'FINANCE_SESSION_SECRET' },
      ]),
    ).toThrow(/reserved/i);

    // Generic declarative ACP entries are ineligible for personal tasks
    const [genericAcp] = buildProvidersFromEntries([
      { id: 'other-acp', label: 'Other ACP', driver: 'acp', command: '/bin/true', args: [], destination: 'OtherVendor' },
    ]);
    expect(providerFitsTask(genericAcp!.meta, 'read-document')).toBe(false);
    expect(providerFitsTask(genericAcp!.meta, 'research')).toBe(true);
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

    // Runtime enforces canonical origin-keyed destination consent (display label alone does NOT grant consent)
    expect(openai.meta.destinationKey).toBe('origin:https://api.openai.com');
    const runtime = new ModelRuntime(new ModelRegistry(providers));
    expect(() => runtime.assertAuthorized('openai', 'read-document', { models: { allowedDestinations: ['Anthropic'], tasks: {} } })).toThrow(DestinationNotApprovedError);
    expect(() => runtime.assertAuthorized('openai', 'read-document', { models: { allowedDestinations: ['OpenAI'], tasks: {} } })).toThrow(DestinationNotApprovedError);
    expect(() => runtime.assertAuthorized('openai', 'read-document', { models: { allowedDestinations: ['Anthropic', 'origin:https://api.openai.com'], tasks: {} } })).not.toThrow();
    expect(() => runtime.assertAuthorized('ollama', 'read-document', { models: { allowedDestinations: [], tasks: {} } })).not.toThrow();
    expect(() => runtime.assertAuthorized('openai', 'research', { models: { allowedDestinations: ['origin:https://api.openai.com'], tasks: {} } })).toThrow(ProviderFailedError);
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
      expect(init?.redirect).toBe('error');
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
