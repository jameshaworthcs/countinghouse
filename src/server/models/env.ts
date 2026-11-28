// Strict environment allow-list for CLI and ACP child processes.
//
// Counting House loads .env into process.env at startup (config.ts), which puts FINANCE_SESSION_SECRET,
// FINANCE_OIDC_CLIENT_SECRET, FINANCE_T212_API_SECRET, INFERENCE_API_KEY and ANTHROPIC_API_KEY in
// process.env. Passing `{ ...process.env }` to a CLI subprocess leaks all of those secrets into the
// child. Every CLI/ACP driver must build its environment through `cliEnv()` instead.

const ALLOWED_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

/**
 * Build a sanitized environment for a CLI/ACP child process from `source` (defaults to `process.env`).
 * Only safe OS/locale/proxy keys are copied; all app secrets (FINANCE_*, ANTHROPIC_API_KEY,
 * INFERENCE_*, etc.) are excluded. In Vitest runs, FAKE_* test harness vars are forwarded so
 * stand-in CLI binaries can read their test controls.
 */
export function cliEnv(extra: Record<string, string | undefined> = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_KEYS) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  if (source.VITEST === 'true') {
    for (const [key, val] of Object.entries(source)) {
      if (key.startsWith('FAKE_') && val !== undefined) out[key] = val;
    }
  }
  out.NO_COLOR = '1';
  for (const [key, val] of Object.entries(extra)) {
    if (val === undefined) delete out[key];
    else out[key] = val;
  }
  return out;
}
