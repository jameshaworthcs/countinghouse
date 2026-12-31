// GET /system's answer (routes/system.ts), field by field: only what is named here is sent. What the app learns of
// itself grows (a repository's root, a remote's address, a model service's own notes), and none of it should reach a
// page, an agent token or a demo's visitor because an object was passed on whole.

import type { SystemResponse } from '../shared/api';
import { maskedSystem, withoutPaths } from '../shared/demo-mask';
import type { ProviderStatusView } from '../shared/providers';
import type { GitStatus } from './git';

type Health = NonNullable<ProviderStatusView['health']>;
type Engine = SystemResponse['engines'][number];

const healthView = (h: Health): Health => ({
  status: h.status,
  aliases: Object.fromEntries(Object.entries(h.aliases).map(([id, a]) => [id, { state: a.state, ...(a.queued !== undefined ? { queued: a.queued } : {}), ...(a.in_flight !== undefined ? { in_flight: a.in_flight } : {}) }])),
  ...(h.gpu ? { gpu: { ...(h.gpu.resident !== undefined ? { resident: h.gpu.resident } : {}), ...(h.gpu.lease ? { lease: { state: h.gpu.lease.state, ...(h.gpu.lease.until !== undefined ? { until: h.gpu.lease.until } : {}) } } : {}) } } : {}),
});

/** A tool by its name, never the folder of this machine it runs from. */
const engineView = (e: Engine): Engine => ({ id: e.id, available: e.available, detail: withoutPaths(e.detail), external: e.external, ...(e.health ? { health: healthView(e.health) } : {}) });

const providerView = (p: ProviderStatusView): ProviderStatusView => ({
  id: p.id,
  label: p.label,
  driver: p.driver,
  locality: p.locality,
  destination: p.destination,
  destinationKey: p.destinationKey,
  billing: p.billing,
  capabilities: p.capabilities,
  available: p.available,
  detail: withoutPaths(p.detail),
  personalApproved: p.personalApproved,
  models: p.models,
  ...(p.health ? { health: healthView(p.health) } : {}),
});

/** Not the repository's folder, nor where its remotes are: an address can hold a key. */
const gitView = (g: GitStatus & { lastError?: string | undefined }): SystemResponse['git'] => ({
  enabled: g.enabled,
  ...(g.branch !== undefined ? { branch: g.branch } : {}),
  dirty: g.dirty,
  ...(g.ahead !== undefined ? { ahead: g.ahead } : {}),
  ...(g.behind !== undefined ? { behind: g.behind } : {}),
  ...(g.remote !== undefined ? { remote: g.remote } : {}),
  ...(g.lastCommit ? { lastCommit: { hash: g.lastCommit.hash, date: g.lastCommit.date, subject: g.lastCommit.subject } } : {}),
  ...(g.lastError ? { lastError: withoutPaths(g.lastError) } : {}),
  ...(g.remotes ? { remotes: g.remotes.map((r) => ({ name: r.name, public: r.public })) } : {}),
  ...(g.remoteWarning ? { remoteWarning: g.remoteWarning } : {}),
});

/** What is sent. `demo`: on demo data anyone may be looking, so no folder or host of the machine it runs on, nor of the services at `addresses`. */
export function systemView(s: Omit<SystemResponse, 'git'> & { git: GitStatus & { lastError?: string | undefined } }, demo?: { addresses: readonly string[] }): SystemResponse {
  const view: SystemResponse = {
    version: s.version,
    dataDir: s.dataDir,
    inboxDir: s.inboxDir,
    workDir: s.workDir,
    formatVersion: s.formatVersion,
    engines: s.engines.map(engineView),
    ...(s.providers ? { providers: s.providers.map(providerView) } : {}),
    selectedEngine: s.selectedEngine,
    git: gitView(s.git),
    inbox: { dir: s.inbox.dir, ...(s.inbox.lastError ? { lastError: s.inbox.lastError } : {}) },
    auth: { configured: s.auth.configured, method: s.auth.method, provider: s.auth.provider, user: s.auth.user },
    counts: { accounts: s.counts.accounts, transactions: s.counts.transactions, balances: s.counts.balances, imports: s.counts.imports, figures: s.counts.figures },
  };
  return demo ? maskedSystem(view, demo.addresses) : view;
}
