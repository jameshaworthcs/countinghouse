// Declarative provider configuration loader (`FINANCE_PROVIDERS_FILE`).
//
// Allows operators to add OpenAI, Gemini API, OpenRouter, Ollama, vLLM, LiteLLM, custom Anthropic
// gateways, or additional ACP agents purely via config JSON outside `data/`, without touching code.
//
// Security invariants:
// - Never accepts raw secrets (`apiKey`, `token`, `secret`, `password`) — keys are referenced by
//   environment variable name (`apiKeyEnv`) only.
// - Never loads a providers file stored inside the git-tracked `dataDir`.
// - Derives `locality` (`local` vs `external`) strictly from the endpoint URL (loopback, RFC 1918
//   private IPv4, Tailscale CGNAT 100.64.0.0/10, `.ts.net`, IPv6 ULA/link-local) — config cannot
//   spoof a cloud endpoint as `local` to bypass destination consent.

import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { isValidProviderId, ProviderIdSchema, type ModelDescriptor } from '../../shared/providers';
import { EFFORTS } from '../../shared/tasks';
import { AcpProvider } from './drivers/acp';
import { AnthropicApiProvider } from './drivers/anthropic';
import { OpenAiCompatProvider } from './drivers/openai-compat';
import type { ModelProvider } from './types';

/** Classify an HTTP(S) URL strictly into `local` (on-host / LAN / tailnet) or `external`. */
export function classifyUrlLocality(urlStr: string): 'local' | 'external' {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error(`Invalid provider baseUrl: ${urlStr}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported provider URL protocol "${url.protocol}": expected http or https.`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.ts.net')) {
    return 'local';
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    const parts = host.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    // 127.0.0.0/8 loopback
    if (a === 127) return 'local';
    // 10.0.0.0/8 private
    if (a === 10) return 'local';
    // 172.16.0.0/12 private
    if (a === 172 && b >= 16 && b <= 31) return 'local';
    // 192.168.0.0/16 private
    if (a === 192 && b === 168) return 'local';
    // 100.64.0.0/10 Tailscale CGNAT
    if (a === 100 && b >= 64 && b <= 127) return 'local';
    // 169.254.0.0/16 link-local
    if (a === 169 && b === 254) return 'local';
    return 'external';
  }
  if (ipKind === 6) {
    if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
      return 'local';
    }
    return 'external';
  }
  return 'external';
}

function destinationKeyOf(destination: string, locality: 'local' | 'external'): string {
  if (locality === 'local') return 'local';
  const slug = destination
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'external';
}

const ModelEntrySchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().min(1).max(120).optional(),
    vision: z.boolean().optional(),
  })
  .strict();

const OpenAiCompatConfigSchema = z
  .object({
    id: ProviderIdSchema,
    label: z.string().min(1).max(80),
    driver: z.literal('openai-compat'),
    baseUrl: z.string().url(),
    destination: z.string().min(1).max(80).optional(),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
      .optional(),
    apiKeyRequired: z.boolean().optional(),
    billing: z.enum(['local', 'metered', 'subscription']).optional(),
    vision: z.boolean().optional(),
    reasoning: z.enum(['none', 'toggle', 'effort']).optional(),
    structuredMode: z.enum(['json_schema', 'json_object', 'prompt']).optional(),
    discoverModels: z.boolean().optional(),
    headers: z.record(z.string().min(1).max(60), z.string().max(200)).optional(),
    models: z.array(ModelEntrySchema).max(60).optional(),
  })
  .strict();

const AnthropicConfigSchema = z
  .object({
    id: ProviderIdSchema,
    label: z.string().min(1).max(80),
    driver: z.literal('anthropic'),
    baseUrl: z.string().url().optional(),
    destination: z.string().min(1).max(80).optional(),
    apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
    models: z.array(ModelEntrySchema).max(40).optional(),
  })
  .strict();

const AcpConfigSchema = z
  .object({
    id: ProviderIdSchema,
    label: z.string().min(1).max(80),
    driver: z.literal('acp'),
    command: z.string().min(1).max(200),
    args: z.array(z.string().max(200)).max(30).default([]),
    destination: z.string().min(1).max(80),
    billing: z.enum(['local', 'metered', 'subscription']).optional(),
    profileDir: z.string().min(1).max(300).optional(),
    models: z.array(ModelEntrySchema).max(40).optional(),
  })
  .strict();

export const ProviderConfigEntrySchema = z.discriminatedUnion('driver', [OpenAiCompatConfigSchema, AnthropicConfigSchema, AcpConfigSchema]);

export const ProvidersFileSchema = z
  .object({
    providers: z.array(ProviderConfigEntrySchema).max(30),
  })
  .strict();

export type ProviderConfigEntry = z.infer<typeof ProviderConfigEntrySchema>;

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toDescriptors(
  entries: z.infer<typeof ModelEntrySchema>[] | undefined,
  defaults: { vision: boolean; reasoning: 'none' | 'toggle' | 'effort'; structured: 'native' | 'json-object' | 'prompt-repair' },
): ModelDescriptor[] | undefined {
  if (!entries?.length) return undefined;
  return entries.map((m) => ({
    id: m.id,
    label: m.label ?? m.id,
    vision: m.vision ?? defaults.vision,
    pdfNative: false,
    structuredOutput: defaults.structured,
    reasoning: defaults.reasoning,
    ...(defaults.reasoning === 'effort' ? { efforts: [...EFFORTS] } : {}),
  }));
}

const BUILTIN_PROVIDER_IDS = new Set(['inference', 'claude-cli', 'claude-api', 'antigravity']);

/** Instantiate ModelProvider drivers from validated config entries. */
export function buildProvidersFromEntries(entries: ProviderConfigEntry[], env: NodeJS.ProcessEnv = process.env): ModelProvider[] {
  const out: ModelProvider[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isValidProviderId(entry.id)) {
      throw new Error(`Invalid or reserved provider id "${String(entry.id)}" in providers file.`);
    }
    const id = entry.id;
    if (BUILTIN_PROVIDER_IDS.has(id)) {
      throw new Error(`Provider id "${id}" is reserved for a built-in provider; choose a distinct id.`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate provider id "${id}" in providers file.`);
    }
    seen.add(id);

    if (entry.driver === 'openai-compat') {
      const locality = classifyUrlLocality(entry.baseUrl);
      const destination = locality === 'local' ? 'this machine' : (entry.destination ?? new URL(entry.baseUrl).host);
      const destinationKey = destinationKeyOf(destination, locality);
      const apiKey = entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined;
      const reasoning = entry.reasoning ?? 'effort';
      const vision = entry.vision ?? true;
      const models = toDescriptors(entry.models, {
        vision,
        reasoning,
        structured: entry.structuredMode === 'prompt' ? 'prompt-repair' : entry.structuredMode === 'json_object' ? 'json-object' : 'native',
      });
      out.push(
        new OpenAiCompatProvider({
          id: entry.id,
          label: entry.label,
          destination,
          destinationKey,
          locality,
          billing: entry.billing ?? (locality === 'local' ? 'local' : 'metered'),
          baseUrl: entry.baseUrl,
          apiKey,
          apiKeyEnv: entry.apiKeyEnv,
          apiKeyRequired: entry.apiKeyRequired ?? Boolean(entry.apiKeyEnv),
          ...(entry.headers ? { extraHeaders: entry.headers } : {}),
          vision,
          reasoning,
          ...(entry.structuredMode ? { structuredMode: entry.structuredMode } : {}),
          ...(models ? { models } : {}),
          ...(entry.discoverModels !== undefined ? { discoverModels: entry.discoverModels } : {}),
        }),
      );
    } else if (entry.driver === 'anthropic') {
      const locality = entry.baseUrl ? classifyUrlLocality(entry.baseUrl) : 'external';
      const destination = locality === 'local' ? 'this machine' : (entry.destination ?? (entry.baseUrl ? new URL(entry.baseUrl).host : 'Anthropic'));
      const destinationKey = destinationKeyOf(destination, locality);
      const models = toDescriptors(entry.models, { vision: true, reasoning: 'effort', structured: 'native' });
      out.push(
        new AnthropicApiProvider({
          id: entry.id,
          label: entry.label,
          destination,
          destinationKey,
          locality,
          apiKey: env[entry.apiKeyEnv],
          baseUrl: entry.baseUrl,
          ...(models ? { models } : {}),
        }),
      );
    } else {
      const locality = 'external' as const;
      const destinationKey = destinationKeyOf(entry.destination, locality);
      const models = toDescriptors(entry.models, { vision: true, reasoning: 'effort', structured: 'prompt-repair' });
      out.push(
        new AcpProvider({
          id: entry.id,
          label: entry.label,
          destination: entry.destination,
          destinationKey,
          locality,
          billing: entry.billing ?? 'subscription',
          command: entry.command,
          args: entry.args,
          ...(entry.profileDir ? { profileDir: entry.profileDir } : {}),
          ...(models ? { defaultModels: models } : {}),
        }),
      );
    }
  }
  return out;
}

/**
 * Load declarative providers from `FINANCE_PROVIDERS_FILE`.
 * Refuses to load any file located inside `dataDir` so config stays out of git-tracked data.
 */
export function loadProvidersFile(filePath: string | undefined, opts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {}): ModelProvider[] {
  if (!filePath) return [];
  if (opts.dataDir && isInside(filePath, opts.dataDir)) {
    throw new Error(`FINANCE_PROVIDERS_FILE (${filePath}) must live outside FINANCE_DATA_DIR so provider config is never tracked in git.`);
  }
  if (!existsSync(filePath)) {
    console.warn(`[models] FINANCE_PROVIDERS_FILE not found at ${filePath}; skipping.`);
    return [];
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  const parsed = ProvidersFileSchema.parse(raw);
  return buildProvidersFromEntries(parsed.providers, opts.env ?? process.env);
}
