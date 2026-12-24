// Who does a piece of model work now (Settings → Models), in the page's own words: the local model, or the
// provider and model you chose, and where what it reads goes. Pages that start such work say it from here,
// so none says it stays on this machine when it does not.

import type { SystemResponse } from '../../shared/api';
import type { TaskKind } from '../../shared/enums';
import type { Settings } from '../../shared/schema';
import { resolveTask, TASKS } from '../../shared/task-table';
import { useAppData } from './data';
import { useSystem } from './system';

const BUILTIN_DEST_ALIASES: Record<string, string[]> = {
  anthropic: ['anthropic'],
  'google-antigravity': ['google-antigravity', 'google (antigravity)'],
};
/** Every way a destination may be written in the settings (src/server/models/registry.ts, `isDestinationApproved`). */
export function destinationNames(destinationKey: string): Set<string> {
  const key = destinationKey.trim().toLowerCase();
  return new Set([key, ...(BUILTIN_DEST_ALIASES[key] ?? [])]);
}
/** Whether you have allowed personal data to go to a destination outside. */
export function isDestAllowed(dest: { destinationKey: string }, allowed: string[] | undefined): boolean {
  if (allowed === undefined) return dest.destinationKey === 'anthropic';
  const names = destinationNames(dest.destinationKey);
  return allowed.some((d) => names.has(d.trim().toLowerCase()));
}

export interface Doer {
  /** "the local model", "Claude", "Example Provider". */
  name: string;
  model: string;
  /** On your own machines: nothing it reads leaves them. */
  local: boolean;
  /** Where what it reads goes, when it is not local. */
  destination?: string;
  /** It would do the work, but personal data may not go there yet: nothing is sent until you allow it. */
  held?: boolean;
}

/** The provider and model a task runs on: undefined until the providers are known, as a guess could say data stays here when it does not. */
export function doerOf(task: TaskKind, settings: Pick<Settings, 'models'>, providers: SystemResponse['providers']): Doer | undefined {
  if (!providers) return undefined;
  const c = resolveTask(task, settings.models.tasks, providers.map((p) => ({ meta: p, models: p.models })));
  const p = providers.find((x) => x.id === c.engine);
  if (c.engine === 'inference') return { name: 'the local model', model: c.model, local: true };
  const claude = c.engine === 'claude-cli' || c.engine === 'claude-api';
  const local = p?.locality === 'local';
  const doer = { name: claude ? 'Claude' : (p?.label ?? c.engine), model: c.model, local };
  if (local) return doer;
  // Choosing an outside provider for a task is one permission, and its destination another: both are needed.
  const held = TASKS[task].privacy === 'personal' && !isDestAllowed({ destinationKey: p?.destinationKey ?? (claude ? 'anthropic' : c.engine) }, settings.models.allowedDestinations);
  return { ...doer, destination: p?.destination ?? (claude ? 'Anthropic' : c.engine), ...(held ? { held } : {}) };
}

export function useDoer(task: TaskKind): Doer | undefined {
  const { data } = useAppData();
  return doerOf(task, data.settings, useSystem().data?.providers);
}

/** "The local model (fast-chat)", to start a sentence; "The model set in Settings → Models" until it is known. */
export function doerName(d: Doer | undefined): string {
  if (!d) return 'The model set in Settings → Models';
  return `${d.name.charAt(0).toUpperCase()}${d.name.slice(1)}${d.model ? ` (${d.model})` : ''}`;
}
/** Where what it reads goes, to end a sentence: ", on your own machines" or ", which sends them to Anthropic". Nothing until it is known, nor of one that is held back (`doerHeld`): it sends nothing. */
export const doerWhere = (d: Doer | undefined): string => (!d || d.held ? '' : d.local ? ', on your own machines' : `, which sends them to ${d.destination}`);
/** Why one that is held back does nothing yet, as a sentence; undefined for one that may work. */
export const doerHeld = (d: Doer | undefined): string | undefined => (d?.held ? `Nothing is sent to ${d.destination} until you allow personal data to go there in Settings → Models.` : undefined);
