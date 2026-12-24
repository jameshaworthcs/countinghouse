// Who does a piece of model work now (Settings → Models), in the page's own words: the local model, or the
// provider and model you chose, and where what it reads goes. Pages that start such work say it from here,
// so none says it stays on this machine when it does not.

import type { SystemResponse } from '../../shared/api';
import type { Settings } from '../../shared/schema';
import { resolveTask, type TaskKind } from '../../shared/tasks';
import { useAppData } from './data';
import { useSystem } from './system';

export interface Doer {
  /** "the local model", "Claude", "Example Provider". */
  name: string;
  model: string;
  /** On your own machines: nothing it reads leaves them. */
  local: boolean;
  /** Where what it reads goes, when it is not local. */
  destination?: string;
}

/** The provider and model a task runs on: undefined until the providers are known, as a guess could say data stays here when it does not. */
export function doerOf(task: TaskKind, settings: Pick<Settings, 'models'>, providers: SystemResponse['providers']): Doer | undefined {
  if (!providers) return undefined;
  const c = resolveTask(task, settings.models.tasks, providers.map((p) => ({ meta: p, models: p.models })));
  const p = providers.find((x) => x.id === c.engine);
  if (c.engine === 'inference') return { name: 'the local model', model: c.model, local: true };
  const claude = c.engine === 'claude-cli' || c.engine === 'claude-api';
  const local = p?.locality === 'local';
  return { name: claude ? 'Claude' : (p?.label ?? c.engine), model: c.model, local, ...(local ? {} : { destination: p?.destination ?? (claude ? 'Anthropic' : c.engine) }) };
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
/** Where what it reads goes, to end a sentence: ", on your own machines" or ", which sends them to Anthropic". Nothing until it is known. */
export const doerWhere = (d: Doer | undefined): string => (!d ? '' : d.local ? ', on your own machines' : `, which sends them to ${d.destination}`);
