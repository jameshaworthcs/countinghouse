// Settings → Models: which model does each piece of model work (src/shared/tasks.ts).
// Data-driven from GET /api/system's `providers` list: renders per-destination personal-data
// consent switches, capability-filtered provider/model selectors, reasoning controls, structured
// fallback targets, and per-institution overrides.

import { CircleAlert, CircleCheck } from 'lucide-react';
import type { SystemResponse } from '../../shared/api';
import { EVAL_SETS, NOT_TESTED, promptNow, readiness } from '../../shared/eval-gates';
import type { ModelDescriptor, ProviderStatusView } from '../../shared/providers';
import type { Settings } from '../../shared/schema';
import { formatDate } from '../../shared/dates';
import { CLAUDE_MODELS, EFFORTS, INFERENCE_ALIASES, TASK_KINDS, type Effort, type TaskEngine, type TaskKind } from '../../shared/enums';
import { fallbackTargetFor, modelFits, providerFitsTask, reasoningOf, resolveInstitutionOverrides, resolveTask, TASKS, type ProviderSummaryForTask } from '../../shared/task-table';
import type { TaskChoiceInput } from '../../shared/tasks';
import { useAppData } from '../lib/data';
import { destinationNames, isDestAllowed } from '../lib/models';
import { Badge, Callout, Card, Field, Input, Select, Switch } from './ui';

const STATIC_ENGINE_NAMES: Record<string, string> = {
  inference: 'Local model (this machine)',
  'claude-cli': 'Claude, via your Claude login',
  'claude-api': 'Claude API',
  ocr: 'Offline OCR (lower accuracy)',
  off: 'Off',
};

const INSTITUTION_NAMES: Record<string, string> = { 'ns-and-i': 'NS&I' };

const NEED_NAMES: Record<string, string> = {
  vision: 'reads images',
  web: 'web search',
  tools: 'tools',
  reasoning: 'reasoning',
  'long-context': 'long input',
  structured: 'structured output',
};

function shortLabel(p: Pick<ProviderStatusView, 'id' | 'label'>): string {
  if (p.id === 'claude-cli' || p.id === 'claude-api') return 'Claude';
  return p.label;
}

function consentTokenFor(dest: { destination: string; destinationKey: string }): string {
  // Built-in external destinations use readable labels; declarative endpoints persist canonical origin keys.
  if (dest.destinationKey === 'anthropic' || dest.destinationKey === 'google-antigravity') return dest.destination;
  return dest.destinationKey;
}

function defaultModelForProvider(p: ProviderStatusView, task: TaskKind): string {
  const def = TASKS[task];
  if (p.id === 'inference') return def.local?.model ?? INFERENCE_ALIASES.find((a) => modelFits(task, 'inference', a.id))?.id ?? 'fast-chat';
  if (p.id === 'claude-cli' || p.id === 'claude-api') return def.claude.model;
  const fit = p.models.find((m) => !def.needs.includes('vision') || m.vision !== false);
  return fit?.id ?? p.models[0]?.id ?? '';
}

/** ", not tested" after a model with no evaluation passed for this task, or none on the prompt it would run on, where it is offered to stand in. */
function untested(task: TaskKind, engine: TaskEngine, model: string, prompt: string | undefined): string {
  const r = readiness(task, { engine, model }, prompt);
  return r.state === 'passed' ? '' : r.state === 'older' ? `, tested on another prompt (${r.pass!.promptVersion})` : `, ${NOT_TESTED}`;
}

/** Whether the model a task runs on has passed the task's evaluation on the prompt it runs on now (shared/eval-gates.ts), and what that means. */
export function TestedLine({ task, engine, model, prompt }: { task: TaskKind; engine: TaskEngine; model: string; prompt: string | undefined }) {
  const r = readiness(task, { engine, model }, prompt);
  if (r.state === 'passed') return <p className="mt-1 text-xs text-ink-3">{model} passed this task’s evaluation on {formatDate(r.pass!.on)} ({r.pass!.promptVersion}): {r.pass!.score}.</p>;
  if (r.state === 'older') return <p className="mt-1 text-xs text-ink-3">{model} passed this task’s evaluation on {formatDate(r.pass!.on)}, but on another prompt ({r.pass!.promptVersion}: {r.pass!.score}). It has not been tested on the one it runs on now ({prompt}): check what it gives.</p>;
  return <p className="mt-1 text-xs text-ink-3">{EVAL_SETS[task] ? `${model || 'This model'} has not passed this task’s evaluation` : 'This task has no evaluation yet'}: check what it gives.</p>;
}

function TaskRow({
  task,
  s,
  set,
  providers,
  summaries,
}: {
  task: TaskKind;
  s: Settings;
  set: (task: TaskKind, patch: TaskChoiceInput) => void;
  providers: ProviderStatusView[];
  summaries: ProviderSummaryForTask[];
}) {
  const def = TASKS[task];
  const rawInput = s.models.tasks[task];
  const c = resolveTask(task, s.models.tasks, summaries);
  const byId = new Map(providers.map((p) => [p.id, p]));
  const active = byId.get(c.engine);

  // Build engine options dynamically from capable registered providers plus special built-ins (ocr/off).
  const capableProviders = providers.filter((p) => providerFitsTask(p, task, rawInput));
  const engineOptions: { id: TaskEngine; label: string }[] = capableProviders.map((p) => ({ id: p.id, label: p.label }));
  if (def.engines.includes('ocr')) engineOptions.push({ id: 'ocr', label: STATIC_ENGINE_NAMES.ocr! });
  if (def.engines.includes('off')) engineOptions.push({ id: 'off', label: STATIC_ENGINE_NAMES.off! });
  // Fallback when /api/system hasn't loaded yet.
  if (!providers.length) {
    for (const e of def.engines) engineOptions.push({ id: e, label: STATIC_ENGINE_NAMES[e] ?? e });
  }
  if (!engineOptions.some((o) => o.id === c.engine)) {
    engineOptions.push({ id: c.engine, label: `${STATIC_ENGINE_NAMES[c.engine] ?? c.engine} (not configured)` });
  }

  // A task that stays on your own machines until you allow an outside provider for it: those that could then do it.
  const outside = def.localByDefault ? providers.filter((p) => p.locality === 'external' && providerFitsTask(p, task, { allowExternal: true })) : [];
  const outsideAllowed = rawInput?.allowExternal === true;
  const setOutside = (on: boolean) => {
    if (on) return set(task, { allowExternal: true });
    // Taken back, the task and what stands in for it come home too: neither may stay on an outside provider.
    const isOutside = (id: string | undefined) => Boolean(id && byId.get(id)?.locality !== 'local' && id !== 'inference');
    const fallback = typeof rawInput?.fallback === 'object' ? rawInput.fallback?.engine : undefined;
    set(task, { allowExternal: undefined, ...(isOutside(rawInput?.engine) ? { engine: undefined, model: undefined, thinking: undefined, effort: undefined } : {}), ...(isOutside(fallback) ? { fallback: null } : {}) });
  };
  const modelled = c.engine !== 'ocr' && c.engine !== 'off';
  const prompt = promptNow(task, s.extraction.readEverything);
  const tested = modelled ? readiness(task, { engine: c.engine, model: c.model }, prompt).state : 'passed';

  const locked = engineOptions.length <= 1 && c.engine !== 'inference';
  const isLocal = c.engine === 'ocr' || c.engine === 'off' || active?.locality === 'local' || c.engine === 'inference';
  const isExternal = active ? active.locality === 'external' : c.engine === 'claude-cli' || c.engine === 'claude-api';
  const destLabel = active?.destination ?? (c.engine === 'claude-cli' || c.engine === 'claude-api' ? 'Anthropic' : c.engine);
  const destApproved = !isExternal || (active ? isDestAllowed(active, s.models.allowedDestinations) : isDestAllowed({ destinationKey: 'anthropic' }, s.models.allowedDestinations));

  // Models list for the active engine.
  const models: ModelDescriptor[] =
    c.engine === 'inference'
      ? INFERENCE_ALIASES.filter((a) => modelFits(task, 'inference', a.id)).map((a) => ({ id: a.id, label: a.label, vision: a.vision, swapsGpu: a.swapsGpu }))
      : active?.models.length
        ? active.models.filter((m) => !def.needs.includes('vision') || m.vision !== false)
        : c.engine === 'claude-cli' || c.engine === 'claude-api'
          ? CLAUDE_MODELS.map((m) => ({ id: m, label: m.charAt(0).toUpperCase() + m.slice(1), vision: true, reasoning: 'effort' as const, efforts: [...EFFORTS] }))
          : [];
  const selectedModel = models.find((m) => m.id === c.model);
  const alias = c.engine === 'inference' ? INFERENCE_ALIASES.find((a) => a.id === c.model) : undefined;
  const reasoningMode = reasoningOf(c.engine, active);
  const effortOptions: Effort[] = selectedModel?.efforts?.length ? selectedModel.efforts : [...EFFORTS];

  // What stands in when the task's own model cannot: any other provider that can do the task.
  const fallbackProviders = !def.localOnly && c.engine !== 'ocr' && c.engine !== 'off' ? capableProviders.filter((p) => p.id !== c.engine) : [];
  const fbTarget = fallbackTargetFor(task, c.engine, rawInput, summaries);
  const fbProvider = fbTarget ? byId.get(fbTarget.engine) : undefined;
  const fbBlocked = def.privacy === 'personal' && fbProvider?.locality === 'external' && !isDestAllowed(fbProvider, s.models.allowedDestinations);

  // Per-institution overrides (e.g. NS&I for read-document).
  const instOverrides = c.engine === 'inference' && def.local?.claudeFor?.length ? resolveInstitutionOverrides(task, rawInput) : [];

  return (
    <div className="border-t border-line py-3 first:border-t-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-ink">{def.label}</span>
        {isLocal && c.engine !== 'off' && <Badge tone="good">stays on this machine</Badge>}
        {isExternal && (
          <Badge tone={def.privacy === 'public' || destApproved ? 'neutral' : 'warn'}>
            {def.privacy === 'public' ? `sends public identifiers to ${destLabel}` : destApproved ? `sends your data to ${destLabel}` : `not allowed to send your data to ${destLabel}`}
          </Badge>
        )}
        {tested !== 'passed' && <Badge>{tested === 'older' ? 'Not tested on this prompt' : 'Not tested'}</Badge>}
      </div>
      <div className="mt-0.5 text-[12.5px] text-ink-3">
        {def.description} Needs: {def.needs.map((n) => NEED_NAMES[n] ?? n).join(', ')}.
      </div>
      {modelled && <TestedLine task={task} engine={c.engine} model={c.model} prompt={prompt} />}
      {def.localByDefault && (outside.length > 0 || outsideAllowed) && (
        <div className="mt-2">
          <Switch
            checked={outsideAllowed}
            onChange={setOutside}
            label="Allow an outside provider for this"
            description={
              !outsideAllowed
                ? `Off: suggestions stay on your own machines. On: you can choose ${outside.map((p) => `${shortLabel(p)} (${p.destination})`).filter((x, i, all) => all.indexOf(x) === i).join(' or ')} below, and only then is anything sent.`
                : isExternal
                  ? destApproved
                    ? `On: ${active ? shortLabel(active) : c.engine} (${c.model}) does it, so the payments it is asked about are sent to ${destLabel}.`
                    : `On, but ${active ? shortLabel(active) : c.engine} (${c.model}) does nothing yet: no payment is sent to ${destLabel} until you allow personal data to go there above.`
                  : `On, though it still runs on ${active?.label ?? STATIC_ENGINE_NAMES[c.engine] ?? c.engine}: nothing is sent until you choose an outside provider below.`
            }
          />
        </div>
      )}
      {def.privacy === 'personal' && isExternal && !destApproved && (
        <Callout tone="warn" className="mt-2">
          Sending personal data to {destLabel} is currently off. Turn on “Allow sending personal data to {destLabel}” above to run this task there.
        </Callout>
      )}
      {locked ? (
        <div className="mt-2 text-[12.5px] text-ink-3">
          {active?.label ?? STATIC_ENGINE_NAMES[c.engine] ?? c.engine}, {c.model}
          {reasoningMode === 'effort' ? `, effort ${c.effort}` : ''}.
        </div>
      ) : (
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          <Field label="Engine">
            <Select
              value={c.engine}
              onChange={(e) => {
                const nextEngine = e.target.value;
                const nextProvider = byId.get(nextEngine);
                const nextModel = nextProvider ? defaultModelForProvider(nextProvider, task) : undefined;
                // A task never falls back to the engine it already runs on.
                const same = typeof rawInput?.fallback === 'object' && rawInput.fallback?.engine === nextEngine;
                set(task, { engine: nextEngine, model: nextModel || undefined, thinking: undefined, ...(same ? { fallback: null } : {}) });
              }}
            >
              {engineOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          {c.engine !== 'ocr' && c.engine !== 'off' && (
            <Field label="Model">
              {models.length > 0 ? (
                <Select value={models.some((m) => m.id === c.model) ? c.model : '__custom'} onChange={(e) => e.target.value !== '__custom' && set(task, { model: e.target.value })}>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                  {c.model && !models.some((m) => m.id === c.model) && <option value="__custom">{c.model}</option>}
                </Select>
              ) : (
                <Input value={c.model} onChange={(e) => set(task, { model: e.target.value.trim() || undefined })} placeholder="Model ID" />
              )}
            </Field>
          )}
          {c.engine !== 'ocr' && c.engine !== 'off' && reasoningMode === 'effort' && (
            <Field label="Effort">
              <Select value={effortOptions.includes(c.effort) ? c.effort : effortOptions[0] ?? 'high'} onChange={(e) => set(task, { effort: e.target.value as Effort })}>
                {effortOptions.map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {c.engine !== 'ocr' && c.engine !== 'off' && reasoningMode === 'toggle' && (
            <div className="sm:col-span-3">
              <Switch
                checked={c.thinking}
                onChange={(v) => set(task, { thinking: v })}
                label="Think before answering"
                description={`Slower (several times as long)${c.engine === 'inference' ? ', within a 16k-token budget' : ''}. It helps checking a reading and adding things up; it does not help a first reading.`}
              />
            </div>
          )}
          {c.engine === 'inference' && (def.local?.claudeFor ?? []).length > 0 && (
            <div className="sm:col-span-3 flex flex-col gap-2">
              {(def.local?.claudeFor ?? []).map((instId) => {
                const existing = instOverrides.find((ov) => ov.institutions.includes(instId));
                const overrideEngine = existing?.engine ?? '';
                const overrideProvider = overrideEngine ? byId.get(overrideEngine) : undefined;
                return (
                  <Field
                    key={instId}
                    label={`${INSTITUTION_NAMES[instId] ?? instId}’s documents`}
                    hint={
                      overrideProvider
                        ? `Once a reading shows a document is ${INSTITUTION_NAMES[instId] ?? instId}’s, or when you drop it onto that account, ${shortLabel(overrideProvider)} reads and checks it (${overrideProvider.locality === 'local' ? 'stays on this machine' : `sends it to ${overrideProvider.destination}`}).${overrideProvider.locality === 'external' && !isDestAllowed(overrideProvider, s.models.allowedDestinations) ? ` Nothing is sent until you allow personal data to go to ${overrideProvider.destination} above.` : ''}`
                        : `The local model reads ${INSTITUTION_NAMES[instId] ?? instId}’s Premium Bonds screens poorly (50% and 29% on the evaluation set). Choose another provider here to route them automatically.`
                    }
                    className="max-w-md"
                  >
                    <Select
                      value={overrideEngine}
                      onChange={(e) => {
                        const targetId = e.target.value;
                        const others = instOverrides.filter((ov) => !ov.institutions.includes(instId));
                        if (!targetId) {
                          set(task, { overrides: others, claudeFor: undefined });
                        } else {
                          const tp = byId.get(targetId);
                          const nextOv = {
                            institutions: [instId],
                            engine: targetId,
                            ...(tp ? { model: defaultModelForProvider(tp, task) } : {}),
                            ...(tp?.capabilities.reasoning === 'effort' ? { effort: def.claude.effort } : {}),
                          };
                          set(task, { overrides: [...others, nextOv], claudeFor: undefined });
                        }
                      }}
                    >
                      <option value="">Keep on local model</option>
                      {fallbackProviders.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.label} ({p.locality === 'local' ? 'local' : `sends to ${p.destination}`})
                        </option>
                      ))}
                    </Select>
                  </Field>
                );
              })}
            </div>
          )}
          {fallbackProviders.length > 0 && (
            <div className="sm:col-span-3">
              <Field
                label={isLocal ? 'When the local model cannot' : `When ${active ? shortLabel(active) : 'it'} cannot`}
                hint={
                  fbTarget
                    ? `${fbProvider ? shortLabel(fbProvider) : fbTarget.engine}${fbTarget.model ? ` (${fbTarget.model})` : ''} stands in instead${fbProvider?.locality === 'local' ? ', on this machine' : `, which sends ${def.privacy === 'personal' ? 'what it reads, your documents included,' : 'it'} to ${fbProvider?.destination ?? fbTarget.engine}`}.${fbBlocked ? ` It will not run until you allow sending personal data to ${fbProvider?.destination} above.` : ''}`
                    : c.engine === 'inference'
                      ? 'Off: the work waits for the local model (up to 12 hours while it is down or its GPU is lent out), and you can pick another provider yourself.'
                      : 'Off: the work fails, and you can run it again or pick another provider yourself.'
                }
                className="max-w-md"
              >
                <Select
                  value={fbTarget?.engine ?? ''}
                  onChange={(e) => {
                    const targetId = e.target.value;
                    if (!targetId) {
                      set(task, { fallback: null });
                    } else {
                      const tp = byId.get(targetId);
                      set(task, {
                        fallback: {
                          engine: targetId,
                          ...(tp ? { model: defaultModelForProvider(tp, task) } : {}),
                          ...(tp?.capabilities.reasoning === 'effort' ? { effort: def.claude.effort } : {}),
                        },
                      });
                    }
                  }}
                >
                  <option value="">{c.engine === 'inference' ? 'Wait for the local model (no fallback)' : 'No fallback'}</option>
                  {fallbackProviders.map((p) => (
                    <option key={p.id} value={p.id}>
                      Fall back to {p.label} ({p.locality === 'local' ? 'local' : `sends to ${p.destination}`}
                      {untested(task, p.id, defaultModelForProvider(p, task), prompt)})
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          )}
        </div>
      )}
      {alias?.swapsGpu && c.engine === 'inference' && (
        <Callout tone="warn" className="mt-2">
          {alias.id} is an experiment: loading it swaps the GPU, so its first answer takes 2–3 minutes and it holds the card for at least 10, slowing everyone else’s work. Use it for a comparison, not every day.
        </Callout>
      )}
    </div>
  );
}

export function ModelsCard({ s, setS, sys }: { s: Settings; setS: (s: Settings) => void; sys: SystemResponse | undefined }) {
  // Set aside's task shows only to someone who uses Set aside.
  const hasEarmarks = useAppData().data.earmarks.length > 0;
  const providers: ProviderStatusView[] = sys?.providers ?? [];
  const summaries: ProviderSummaryForTask[] = providers.map((p) => ({ meta: p, models: p.models }));
  const ocrEngine = sys?.engines.find((e) => e.id === 'ocr');

  const set = (task: TaskKind, patch: TaskChoiceInput) => {
    const prev = s.models.tasks[task] ?? {};
    const next = Object.fromEntries(Object.entries({ ...prev, ...patch }).filter(([, v]) => v !== undefined)) as TaskChoiceInput;
    setS({ ...s, models: { ...s.models, tasks: { ...s.models.tasks, [task]: next } } });
  };

  // Deduplicate external destinations so the owner grants consent once per destination (e.g. Anthropic, Google (Antigravity)).
  const externalDests = new Map<string, { destination: string; destinationKey: string; providerLabels: string[] }>();
  for (const p of providers) {
    if (p.locality !== 'external') continue;
    const prev = externalDests.get(p.destinationKey);
    if (prev) prev.providerLabels.push(p.label);
    else externalDests.set(p.destinationKey, { destination: p.destination, destinationKey: p.destinationKey, providerLabels: [p.label] });
  }

  const toggleDestination = (dest: { destination: string; destinationKey: string }, allow: boolean) => {
    const current = s.models.allowedDestinations ?? ['Anthropic'];
    const names = destinationNames(dest.destinationKey);
    const filtered = current.filter((d) => !names.has(d.trim().toLowerCase()));
    const next = allow ? [...filtered, consentTokenFor(dest)] : filtered;
    setS({ ...s, models: { ...s.models, allowedDestinations: next } });
  };

  const local = providers.find((p) => p.id === 'inference') ?? sys?.engines.find((e) => e.id === 'inference');
  return (
    <Card
      title="Models"
      description="Which provider and model does each piece of work. Local models run on this machine, so nothing they read leaves it. External providers are faster and may offer tools, and only receive personal data when you allow their destination below."
    >
      <ul className="mb-3 flex flex-col gap-2">
        {providers.map((p) => {
          const approved = p.locality === 'local' || isDestAllowed(p, s.models.allowedDestinations);
          return (
            <li key={p.id} className="flex items-start gap-2 text-[13px]">
              {p.available ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" /> : <CircleAlert className="mt-0.5 size-4 shrink-0 text-ink-3" />}
              <div>
                <span className="font-medium text-ink">{p.label}</span>
                {p.locality === 'local' ? (
                  <Badge tone="good" className="ml-2">
                    stays on this machine
                  </Badge>
                ) : (
                  <Badge tone={approved ? 'neutral' : 'warn'} className="ml-2 whitespace-normal">
                    sends to {p.destination}
                    {!approved ? ' (off for personal data)' : ''}
                  </Badge>
                )}
                <div className="text-ink-3">{p.detail}</div>
              </div>
            </li>
          );
        })}
        {ocrEngine && (
          <li className="flex items-start gap-2 text-[13px]">
            {ocrEngine.available ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" /> : <CircleAlert className="mt-0.5 size-4 shrink-0 text-ink-3" />}
            <div>
              <span className="font-medium text-ink">{STATIC_ENGINE_NAMES.ocr}</span>
              <Badge tone="good" className="ml-2">
                stays on this machine
              </Badge>
              <div className="text-ink-3">{ocrEngine.detail}</div>
            </div>
          </li>
        )}
      </ul>

      {externalDests.size > 0 && (
        <div className="mb-4 rounded-lg bg-panel-2 px-3.5 py-3">
          <div className="mb-1.5 text-[13px] font-medium text-ink">External destinations allowed for personal data</div>
          <div className="flex flex-col gap-2">
            {[...externalDests.values()].map((dest) => (
              <Switch
                key={dest.destinationKey}
                checked={isDestAllowed(dest, s.models.allowedDestinations)}
                onChange={(v) => toggleDestination(dest, v)}
                label={`Allow sending personal data to ${dest.destination}`}
                description={`Used by ${dest.providerLabels.join(', ')}. Off: Counting House refuses to send statements, balances or payments there (public research is unaffected).`}
              />
            ))}
          </div>
        </div>
      )}

      {local && !local.available && (
        <Callout tone="warn" className="mb-3">
          The local model is not answering now. Work for it waits until it does, unless its task has a fallback configured.
        </Callout>
      )}
      <div>
        {TASK_KINDS.filter((t) => t !== 'suggest-earmarks' || hasEarmarks).map((t) => (
          <TaskRow key={t} task={t} s={s} set={set} providers={providers} summaries={summaries} />
        ))}
      </div>
      <Field
        label="Ask: tool calls for one question"
        hint="How many times the model may look something up (search payments, a month’s figures…) before it must answer. More finds more, and takes longer."
        className="mt-4 max-w-sm"
      >
        <Input type="number" min={1} max={30} value={s.ask.maxToolCalls} onChange={(e) => setS({ ...s, ask: { ...s.ask, maxToolCalls: Math.min(30, Math.max(1, Math.round(Number(e.target.value) || 8))) } })} />
      </Field>
    </Card>
  );
}
