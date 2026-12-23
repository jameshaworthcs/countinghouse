// Models that follow a script, for running the harnesses and their tests with no model at all: nothing
// is sent anywhere and nothing is paid for. A script is given what a real model would have in front of
// it, and answers one step at a time.

import type { ProviderCapabilities, ProviderMeta } from '../src/shared/providers';
import type { ModelProvider, UnifiedModelRequest, UnifiedModelResult } from '../src/server/models/types';

export interface ScriptedProvider extends ModelProvider {
  /** Every request it was sent, in order. */
  seen: UnifiedModelRequest[];
}

export function scriptedMeta(o: Partial<Omit<ProviderMeta, 'capabilities'>> & { capabilities?: Partial<ProviderCapabilities> } = {}): ProviderMeta {
  const id = o.id ?? 'scripted';
  const locality = o.locality ?? 'local';
  return {
    label: `Scripted model (${id})`,
    driver: 'openai-compat',
    destination: locality === 'local' ? 'this machine' : `Example ${id}`,
    destinationKey: locality === 'local' ? 'local' : `origin:https://${id}.example`,
    billing: locality === 'local' ? 'local' : 'metered',
    ...o,
    id,
    locality,
    capabilities: { vision: false, pdfNative: false, structuredOutput: true, tools: [], hostTools: true, streaming: false, reasoning: 'none', fileMode: 'inline', ...o.capabilities },
  };
}

/** A provider that answers each request with what `answer` gives for it. */
export function scripted(meta: ProviderMeta, answer: (req: UnifiedModelRequest, call: number) => unknown, extra: Partial<UnifiedModelResult> = {}): ScriptedProvider {
  const seen: UnifiedModelRequest[] = [];
  return {
    meta,
    seen,
    configured: () => true,
    status: () => Promise.resolve({ available: true, detail: 'follows a script' }),
    listModels: () => Promise.resolve([{ id: 'script', label: 'Script' }]),
    run: async (req) => {
      seen.push(req);
      const output = await answer(req, seen.length);
      return { engine: meta.id, model: req.model || 'script', text: JSON.stringify(output), output, durationMs: 1, ...extra };
    },
  };
}

/** The results of the tools a model called so far, as it was given them, from its messages. */
export function resultsIn(messages: string[]): string[] {
  return messages.flatMap((m) => m.split(/\n\n(?=You have made \d+ tool calls)/)[0]!).filter((m) => /^(?:Result of step \d+ \(|Step \d+ \()/.test(m));
}
export const resultsOf = (req: Pick<UnifiedModelRequest, 'history' | 'prompt'>): string[] => resultsIn([...(req.history ?? []).filter((m) => m.role === 'user').map((m) => m.content), req.prompt]);

/** A result's JSON. */
export const jsonOf = (result: string): unknown => JSON.parse(result.slice(result.indexOf('\n') + 1));

/** A step of the app's tool loop that calls a tool; `args` it leaves out are null. */
export const callStep = (tool: string, args: Record<string, unknown> = {}, why = `Look with ${tool}`) => ({ step: 'call', why, tool, args, output: null });
/** The step that answers a job. */
export const outputStep = (output: unknown) => ({ step: 'answer', why: 'Done', tool: null, args: null, output });
