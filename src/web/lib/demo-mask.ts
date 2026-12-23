// What the server says of itself (GET /system). On demo data, which is made to be looked at and
// photographed, the parts that name a real machine are taken out before anything shows them: its
// folders, and the host its model service is on.

import type { SystemResponse } from '../../shared/api';

/** A folder of this machine, as the demo shows it: its own name, not where it is or whose. */
export const demoPath = (dir: string): string => `…/${dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''}`;

const DEMO_HOST = 'model-service.example';
/** An absolute path inside a sentence (/home/…, /Users/…, C:\…, ~/…). */
const PATHS = /(?:~|\b[A-Za-z]:|(?<![\w.:/]))[\\/](?:[\w.@+-]+[\\/])+[\w.@+-]*/g;
/** A host: a URL's, an address, a name with a port, or a name of several parts (never a version, all digits). */
const HOSTS = /\bhttps?:\/\/[^\s/),]+|\[[0-9a-f:]+\](?::\d+)?|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*:\d{2,5}\b|\b(?=[a-z0-9.-]*[a-z])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\b/gi;

/** A file's name, and the public sites the app itself names: dotted like a host, but not one of anyone's. */
const NOT_A_HOST = /\.(?:log|pdf|csv|tsv|xlsx?|ods|txt|json|jsonl|md|png|jpe?g|webp|heic|html?|qif|ofx|qfx|zip|gz|[cm]?[jt]sx?|py|sh)$|^(?:https?:\/\/)?(?:[\w-]+\.)*(?:gov\.uk|anthropic\.com|claude\.ai)$/i;

/** The app's own addresses (/api/imports/…) are not folders of a machine. */
export const withoutPaths = (text: string): string => text.replace(PATHS, (p) => (p.startsWith('/api/') ? p : demoPath(p)));
export const withoutHosts = (text: string): string => text.replace(HOSTS, (h) => (NOT_A_HOST.test(h) ? h : DEMO_HOST));
/** An error, a log line or a transcript: it says what went wrong, not on whose machine. */
export const withoutMachine = (text: string): string => withoutHosts(withoutPaths(text));

/** The same answer with this machine's folders, hosts and sign-in taken out of what is shown. Ids and keys are kept: things are chosen by them. */
export function maskedSystem(s: SystemResponse): SystemResponse {
  // Only a service someone points the app at has a host of theirs; the rest are named products.
  const services = new Set((s.providers ?? []).filter((p) => p.driver === 'openai-compat' || p.destinationKey.startsWith('origin:')).map((p) => p.id));
  const mask = (id: string, text: string) => (services.has(id) || id === 'inference' ? withoutHosts(withoutPaths(text)) : withoutPaths(text));
  return {
    ...s,
    dataDir: demoPath(s.dataDir),
    inboxDir: demoPath(s.inboxDir),
    workDir: demoPath(s.workDir),
    inbox: { ...s.inbox, dir: demoPath(s.inbox.dir), ...(s.inbox.lastError ? { lastError: withoutPaths(s.inbox.lastError) } : {}) },
    engines: s.engines.map((e) => ({ ...e, detail: mask(e.id, e.detail) })),
    ...(s.providers ? { providers: s.providers.map((p) => ({ ...p, label: mask(p.id, p.label), detail: mask(p.id, p.detail), destination: mask(p.id, p.destination) })) } : {}),
    git: { ...s.git, ...(s.git.lastError ? { lastError: withoutPaths(s.git.lastError) } : {}), ...(s.git.remoteWarning ? { remoteWarning: withoutPaths(s.git.remoteWarning) } : {}) },
  };
}
