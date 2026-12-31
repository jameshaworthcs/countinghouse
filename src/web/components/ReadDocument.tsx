// Reading an import's document: again, by the engine and model you choose; now, by another provider
// when the local model cannot; and what a reading under way is doing.

import { LoaderCircle, RefreshCw } from 'lucide-react';
import { Popover } from 'radix-ui';
import { useState } from 'react';
import type { ImportView, SystemResponse } from '../../shared/api';
import { isModelEngine } from '../../shared/enums';
import type { Settings } from '../../shared/schema';
import { CLAUDE_MODELS, INFERENCE_ALIASES } from '../../shared/enums';
import { providerFitsTask, resolveFallbackTarget, resolveTask } from '../../shared/task-table';
import { api, useApiMutation } from '../lib/api';
import { useAppData } from '../lib/data';
import { isReadByModel, readerOf, readingLine } from '../lib/import-status';
import { useDemoText, useSystem } from '../lib/system';
import { Button, Callout, Card, Field, Select } from './ui';

/** Are documents read by a local model (Settings → Models)? */
export const readsLocally = (settings: Settings, providers?: SystemResponse['providers']) => {
  const c = resolveTask(
    'read-document',
    settings.models.tasks,
    providers?.map((p) => ({ meta: p, models: p.models })),
  );
  const p = providers?.find((x) => x.id === c.engine);
  return p ? p.locality === 'local' : c.engine === 'inference';
};

/**
 * Read it with another provider now: for when the local model is away or could not read it.
 * Picks the configured fallback (if approved and available) or the first approved vision provider,
 * and always names its destination before sending. Hidden until `/system` loads so it never
 * misstates the target destination.
 */
export function ReadWithOther({ rec }: { rec: ImportView }) {
  const { data } = useAppData();
  const sys = useSystem();
  const providers = sys.data?.providers ?? [];
  const fb = resolveFallbackTarget('read-document', data.settings.models.tasks['read-document']);
  const visionProviders = providers.filter((p) => p.id !== 'inference' && providerFitsTask(p, 'read-document') && p.personalApproved && p.available);
  const target =
    (fb ? visionProviders.find((p) => p.id === fb.engine) : undefined) ??
    visionProviders.find((p) => p.id === 'claude-cli') ??
    visionProviders.find((p) => p.id === 'claude-api') ??
    visionProviders[0];
  const engineId = target?.id ?? 'claude-cli';
  const shortNameOf = !target || target.id === 'claude-cli' || target.id === 'claude-api' ? 'Claude' : target.label;
  const dest = target?.destination ?? 'Anthropic';
  const redo = useApiMutation(() => api(`/imports/${rec.id}/reprocess`, { body: { engine: engineId, ...(fb && fb.engine === engineId && fb.model ? { model: fb.model } : {}), interrupt: true } }));
  if (!sys.data || !target) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        loading={redo.isPending}
        onClick={() => confirm(`Read this document with ${shortNameOf}? ${target.locality === 'local' ? 'It stays on your private network.' : `It is sent to ${dest}.`}`) && redo.mutate(undefined)}
      >
        Read with {shortNameOf} instead
      </Button>
      <span className="text-xs text-ink-3">{target.locality === 'local' ? 'Stays on your private network.' : `Sends this document to ${dest}.`}</span>
      {redo.error && <span role="alert" className="text-xs text-bad-ink">{redo.error.message}</span>}
    </span>
  );
}

/** A reading under way: how long it takes, and why it waits when the local model cannot take it. */
export function Reading({ rec }: { rec: ImportView }) {
  const { data } = useAppData();
  const demoText = useDemoText();
  const sys = useSystem();
  const reader = readerOf(rec.readOptions, data.settings, sys.data?.providers);
  const { local } = reader;
  const w = rec.extraction.waiting;
  return (
    <Card>
      <div className="flex items-start gap-3 py-4 text-sm text-ink-2">
        <LoaderCircle className="mt-0.5 size-5 shrink-0 animate-spin text-accent" />
        <div className="flex flex-col gap-2">
          <div>
            {/* A wait is said below, in its own words. */}
            It is {w ? `waiting for ${reader.name}` : readingLine(rec, reader)}.{isReadByModel(rec.document.mediaType) ? ' A second reading, when the checks ask for one, takes as long again.' : ''} You can leave this page; it will be waiting on the Import page.
          </div>
          {w && (
            <Callout tone="warn" title={`Waiting since ${new Date(w.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}>
              {demoText(w.reason)}
              {w.until ? `; it says to try again at ${new Date(w.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}. It keeps trying for up to 12 hours.
            </Callout>
          )}
          {local && rec.status === 'processing' && <ReadWithOther rec={rec} />}
        </div>
      </div>
    </Card>
  );
}

/** Read it again: with nothing to choose for a file this app parses, else by the engine and model chosen in a menu. */
export function ReadAgainMenu({ rec }: { rec: ImportView }) {
  const [open, setOpen] = useState(false);
  const sys = useSystem();
  // As it was asked for last time: one interrupted, or that failed, is asked for again the same way.
  const [engine, setEngine] = useState<string>(rec.readOptions?.engine ?? 'auto');
  const [model, setModel] = useState(rec.readOptions?.model ?? '');
  const sheetRead = /spreadsheet|ms-excel/.test(rec.document.mediaType) && isModelEngine(rec.extraction.engine);
  const retry = useApiMutation(() => api(`/imports/${rec.id}/reprocess`, { body: { engine, ...(model ? { model } : {}), ...(sheetRead ? { readAs: 'document' } : {}) } }), { onSuccess: () => setOpen(false), onError: () => undefined });
  const isDoc = rec.document.mediaType.startsWith('image/') || rec.document.mediaType === 'application/pdf' || sheetRead;
  const providers = (sys.data?.providers ?? []).filter((p) => providerFitsTask(p, 'read-document'));
  const selectedProvider = providers.find((p) => p.id === engine);
  const modelOptions =
    engine === 'inference'
      ? INFERENCE_ALIASES.filter((a) => a.vision).map((a) => ({ id: a.id, label: a.id }))
      : selectedProvider
        ? selectedProvider.models.filter((m) => m.vision !== false).map((m) => ({ id: m.id, label: m.label }))
        : engine === 'claude-cli' || engine === 'claude-api' || engine === 'auto'
          ? CLAUDE_MODELS.map((m) => ({ id: m, label: m.charAt(0).toUpperCase() + m.slice(1) }))
          : [];
  // A file this app parses is read the one way there is: a button, with nothing to choose.
  if (!isDoc)
    return (
      <>
        <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={retry.isPending} onClick={() => retry.mutate(undefined)}>
          Read again
        </Button>
        {retry.error && <span role="alert" className="text-xs text-bad-ink">{retry.error.message}</span>}
      </>
    );
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={retry.isPending}>
          Read again
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="end" sideOffset={6} collisionPadding={12} className="z-50 flex w-72 flex-col gap-3 rounded-xl border border-line bg-panel p-4 shadow-xl" aria-label="Read it again">
          <Field label="Engine">
            <Select
              value={engine}
              onChange={(e) => {
                setEngine(e.target.value);
                setModel('');
              }}
            >
              <option value="auto">As Settings has it</option>
              {providers.length > 0 ? (
                providers.map((p) => (
                  <option key={p.id} value={p.id} disabled={p.locality === 'external' && !p.personalApproved}>
                    {p.label}
                    {p.locality === 'external' && !p.personalApproved ? ' (not allowed)' : ''}
                  </option>
                ))
              ) : (
                <>
                  <option value="inference">Local model</option>
                  <option value="claude-cli">Claude (CLI login)</option>
                  <option value="claude-api">Claude API</option>
                </>
              )}
              <option value="ocr">Offline OCR</option>
            </Select>
          </Field>
          {engine !== 'ocr' && (
            <Field label="Model">
              <Select value={model} onChange={(e) => setModel(e.target.value)}>
                <option value="">Its default</option>
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <p className="text-xs text-ink-3">The new reading takes this one’s place, unless you have changes not saved: then you choose which to keep.</p>
          {retry.error && <Callout tone="bad">{retry.error.message}</Callout>}
          <Button variant="primary" size="sm" loading={retry.isPending} onClick={() => retry.mutate(undefined)}>
            Read it again
          </Button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
