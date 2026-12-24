// What an import being read says of itself: who is reading it, for how long so far, and what holds it
// up. A local model takes minutes and may be busy with something else; one elsewhere is quicker, and
// reads some documents twice. No promise of how long is left, as nothing here knows.

import type { PendingImport, SystemResponse } from '../../shared/api';
import type { Settings } from '../../shared/schema';
import { isInferenceAlias } from '../../shared/enums';
import { resolveTask } from '../../shared/task-table';

export interface Reader {
  name: string;
  /** On this machine, or your own network. */
  local: boolean;
}

/** Who reads this document: the engine or model you asked for, else the one Settings → Models gives. */
export function readerOf(asked: PendingImport['readOptions'], settings: Pick<Settings, 'models'>, providers: SystemResponse['providers'] = []): Reader {
  const chosen = asked?.engine ?? (asked?.model ? (isInferenceAlias(asked.model) ? 'inference' : providers.find((p) => p.models.some((m) => m.id === asked.model))?.id) : undefined);
  const engine = chosen ?? resolveTask('read-document', settings.models.tasks, providers.map((p) => ({ meta: p, models: p.models }))).engine;
  if (engine === 'ocr') return { name: 'offline OCR', local: true };
  if (engine === 'inference') return { name: 'the local model', local: true };
  if (engine === 'claude-cli' || engine === 'claude-api') return { name: 'Claude', local: false };
  const p = providers.find((x) => x.id === engine);
  return { name: p?.label ?? 'the agent', local: p?.locality === 'local' };
}

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** How long it has been read for: whole minutes, once there is one. */
function soFar(startedAt: string | undefined, now: number): string {
  const minutes = startedAt ? Math.floor((now - Date.parse(startedAt)) / 60_000) : 0;
  return minutes >= 1 ? `, ${minutes} min so far` : '';
}

/** A file read by a model or OCR, not parsed by this app in a moment. */
export const isReadByModel = (mediaType: string) => mediaType.startsWith('image/') || mediaType === 'application/pdf';

/** One line for an import waiting to be read, or being read. */
export function readingLine(p: Pick<PendingImport, 'status' | 'document' | 'extraction'>, reader: Reader, now: number = Date.now()): string {
  const document = isReadByModel(p.document.mediaType);
  if (p.status === 'queued') return document ? `waiting its turn: ${reader.name} reads a few at a time` : 'waiting its turn';
  if (!document) return `being read${soFar(p.extraction.startedAt, now)}`;
  const { waiting } = p.extraction;
  if (waiting) return `${waiting.reason.replace(/\.$/, '')} (waiting since ${clock(waiting.since)})`;
  const by = `being read by ${reader.name}${reader.local ? ' on this machine' : ''}${soFar(p.extraction.startedAt, now)}`;
  return reader.local && reader.name !== 'offline OCR' ? `${by}. It takes minutes, and a long statement can take half an hour` : by;
}
