// Declarative provider configuration loader (`FINANCE_PROVIDERS_FILE`).
//
// Allows operators to add OpenAI, Gemini API, OpenRouter, Ollama, vLLM, LiteLLM, custom Anthropic
// gateways, or additional ACP agents purely via config JSON outside `data/`, without touching code.
//
// Security invariants:
// - Never accepts raw secrets (`apiKey`, `token`, `secret`, `password`, credentialed URLs, or
//   auth headers like `Authorization` / `X-Api-Key`) — keys are referenced by env var name only,
//   and internal Counting House env vars (`FINANCE_*`, `INFERENCE_*`) are disallowed.
// - Canonicalizes paths (`realpathSync`) and refuses to load any file inside `dataDir`.
// - Derives `locality` (`local` vs `external`) strictly from the endpoint URL IP/loopback
//   (localhost, 127/8, ::1, RFC 1918 private IPv4, Tailscale CGNAT 100.64/10, IPv6 ULA fc00::/7).
// - Derives external `destinationKey` from the normalized URL origin (`origin:<host>`), never from
//   operator-supplied display labels, and reserves built-in destination labels/keys so declarative
//   entries can never inherit another destination's consent or same-destination swaps.
// - Refuses plain `http://` to anywhere outside the owner's own machines: what is sent, and the key it is
//   sent with, could be read on the way. A name that may be local (`isLocalName`) is allowed here and
//   refused when used if DNS says otherwise (`insecureTransport`, the drivers).
// - Declarative `acp` entries have `personalEligible: false` until hardened isolation is verified.

import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { isValidProviderId, ProviderIdSchema, type ModelDescriptor } from '../../shared/providers';
import { EFFORTS } from '../../shared/tasks';
import { AcpProvider } from './drivers/acp';
import { AnthropicApiProvider } from './drivers/anthropic';
import { OpenAiCompatProvider } from './drivers/openai-compat';
import type { ModelProvider } from './types';

const FORBIDDEN_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-goog-api-key)$/i;
const FORBIDDEN_ENV_RE = /^(?:FINANCE_|INFERENCE_|SESSION_|COOKIE_|OIDC_|AWS_|GITHUB_|NPM_)/i;
const RESERVED_DEST_LABELS = new Set(['anthropic', 'google (antigravity)', 'google-antigravity', 'this machine', 'local']);

/** True when an IP literal is loopback, RFC 1918 private, Tailscale CGNAT (100.64/10), or IPv6 ULA. */
export function isLocalIp(rawIp: string): boolean {
  let ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) ip = ip.slice('::ffff:'.length);
  const kind = isIP(ip);
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    const [a = 0, b = 0] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 Tailscale CGNAT
    return false;
  }
  if (kind === 6) {
    return ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd');
  }
  return false;
}

/** Validate and synchronously classify an HTTP(S) URL by literal IP/localhost (`external` until DNS resolves). */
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
  if (url.username || url.password) {
    throw new Error('Provider baseUrl must not contain embedded credentials (use apiKeyEnv instead).');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost') return 'local';
  if (isIP(host)) return isLocalIp(host) ? 'local' : 'external';
  // DNS hostnames remain external until resolved via `resolveUrlLocality()` to exclusively local IPs.
  return 'external';
}

export type LookupAllFn = (host: string, opts: { all: true }) => Promise<{ address: string; family: number }[]>;

/** Resolve DNS for hostname-based endpoints and return `local` ONLY if every resolved IP is local. */
export async function resolveUrlLocality(urlStr: string, lookupFn: LookupAllFn = dnsLookup): Promise<'local' | 'external'> {
  const sync = classifyUrlLocality(urlStr);
  if (sync === 'local') return 'local';
  const host = new URL(urlStr).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host)) return 'external';
  try {
    const addrs = await Promise.race([
      lookupFn(host, { all: true }),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('DNS lookup timed out')), 3000);
        t.unref();
      }),
    ]);
    return addrs.length > 0 && addrs.every((a) => isLocalIp(a.address)) ? 'local' : 'external';
  } catch {
    return 'external';
  }
}

/** Names only a private network gives out, so whether one is local is for DNS to say when it is used. */
const LOCAL_NAME = /^[^.]+$|\.(?:local|localhost|lan|internal|home\.arpa|ts\.net)$/i;
const isLocalName = (host: string) => !isIP(host) && LOCAL_NAME.test(host.replace(/\.$/, ''));

/** Why this endpoint may not be used: plain http to an address that is not the owner's own. */
export function insecureTransport(urlStr: string, locality: 'local' | 'external'): string | undefined {
  const url = new URL(urlStr);
  if (locality === 'local' || url.protocol === 'https:') return undefined;
  return `${url.host} is not on this machine or your own network, so it must be reached over https (http is only for loopback, private and tailnet addresses).`;
}

/** The same when the providers file is read, before any DNS: a name that may be local waits until it is used. */
function assertSecureTransport(urlStr: string, locality: 'local' | 'external'): void {
  if (isLocalName(new URL(urlStr).hostname.replace(/^\[|\]$/g, ''))) return;
  const why = insecureTransport(urlStr, locality);
  if (why) throw new Error(`Provider baseUrl refused: ${why}`);
}

export function originDestinationKey(urlStr: string, locality: 'local' | 'external'): string {
  if (locality === 'local') return 'local';
  const url = new URL(urlStr);
  return `origin:${url.origin.toLowerCase()}`;
}

function acpDestinationKey(id: string): string {
  return `acp:${id.toLowerCase()}`;
}

function assertSafeDestinationLabel(label: string | undefined): void {
  if (!label) return;
  if (RESERVED_DEST_LABELS.has(label.trim().toLowerCase())) {
    throw new Error(`Destination label "${label}" is reserved for a built-in provider; use a distinct destination name.`);
  }
}

function assertSafeHeaders(headers: Record<string, string> | undefined): void {
  if (!headers) return;
  for (const name of Object.keys(headers)) {
    if (FORBIDDEN_HEADER_RE.test(name.trim())) {
      throw new Error(`Header "${name}" cannot be set in FINANCE_PROVIDERS_FILE (use apiKeyEnv instead of raw credentials).`);
    }
  }
}

function assertSafeEnvName(envName: string | undefined): void {
  if (!envName) return;
  if (FORBIDDEN_ENV_RE.test(envName)) {
    throw new Error(`Environment variable "${envName}" is reserved and cannot be referenced by a declarative provider.`);
  }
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
    baseUrl: z.string().url(),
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

function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent !== abs && existsSync(parent)) {
      try {
        return path.join(realpathSync(parent), path.basename(abs));
      } catch {
        return abs;
      }
    }
    return abs;
  }
}

export function isInsideCanonical(child: string, parent: string): boolean {
  const rel = path.relative(canonicalPath(parent), canonicalPath(child));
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
      assertSafeDestinationLabel(entry.destination);
      assertSafeHeaders(entry.headers);
      assertSafeEnvName(entry.apiKeyEnv);
      const locality = classifyUrlLocality(entry.baseUrl);
      assertSecureTransport(entry.baseUrl, locality);
      const host = new URL(entry.baseUrl).host;
      const destination = locality === 'local' ? 'this machine' : (entry.destination ?? host);
      const destinationKey = originDestinationKey(entry.baseUrl, locality);
      const apiKey = entry.apiKeyEnv ? env[entry.apiKeyEnv] : undefined;
      // Default to 'none' so non-reasoning OpenAI-compatible models never get an unexpected reasoning_effort param.
      const reasoning = entry.reasoning ?? 'none';
      const vision = entry.vision ?? true;
      const models = toDescriptors(entry.models, {
        vision,
        reasoning,
        structured: entry.structuredMode === 'prompt' ? 'prompt-repair' : entry.structuredMode === 'json_object' ? 'json-object' : 'native',
      });
      out.push(
        new OpenAiCompatProvider({
          id,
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
      assertSafeDestinationLabel(entry.destination);
      assertSafeEnvName(entry.apiKeyEnv);
      const locality = classifyUrlLocality(entry.baseUrl);
      assertSecureTransport(entry.baseUrl, locality);
      const host = new URL(entry.baseUrl).host;
      const destination = locality === 'local' ? 'this machine' : (entry.destination ?? host);
      const destinationKey = originDestinationKey(entry.baseUrl, locality);
      const models = toDescriptors(entry.models, { vision: true, reasoning: 'effort', structured: 'native' });
      out.push(
        new AnthropicApiProvider({
          id,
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
      assertSafeDestinationLabel(entry.destination);
      const locality = 'external' as const;
      const destinationKey = acpDestinationKey(id);
      const models = toDescriptors(entry.models, { vision: true, reasoning: 'effort', structured: 'prompt-repair' });
      // Declarative ACP providers lack verified Antigravity-style PreToolUse isolation, so they are
      // ineligible for personal tasks (public research only).
      out.push(
        new AcpProvider({
          id,
          label: entry.label,
          destination: entry.destination,
          destinationKey,
          locality,
          billing: entry.billing ?? 'subscription',
          command: entry.command,
          args: entry.args,
          personalEligible: false,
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
 * Refuses to load any file (including via symlinks) inside `dataDir` so config stays out of git-tracked data.
 */
export function loadProvidersFile(filePath: string | undefined, opts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {}): ModelProvider[] {
  if (!filePath) return [];
  if (opts.dataDir && isInsideCanonical(filePath, opts.dataDir)) {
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
