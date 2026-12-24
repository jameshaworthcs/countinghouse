// What the app says of an answer whatever the model said (docs/ARCHITECTURE.md, "Ask"): the disclaimer
// Self Assessment always carries (CLAUDE.md, "Invariants"), and that a projection is one, with what it
// rests on. Worked out from the tools the model called, never left for it to remember.

import type { AskAnswer, AskFigure, AskLabel, AskStep } from '../shared/ask';
import { CHECK_EVERYTHING_TITLE, SA_DISCLAIMER } from '../shared/disclaimers';
import { figuresIn, gives } from './agents/known-figures';
import { hasProjected, projectedAmounts, speaksAhead, speaksOfNow, withoutNamesOf } from './ask-figures';

type Step = Pick<AskStep, 'tool' | 'error' | 'resultText'>;

/** A step's result, as the model was given it. */
function resultOf(step: Step): Record<string, unknown> {
  const at = step.resultText.indexOf('{');
  if (step.error || at < 0) return {};
  try {
    return JSON.parse(step.resultText.slice(at)) as Record<string, unknown>;
  } catch {
    return {};
  }
}

interface GivenAssumption {
  label?: unknown;
  percent?: unknown;
  value?: unknown;
  source?: unknown;
}

/** The assumptions a result gives, wherever in it they are. */
function assumptionsIn(value: unknown): NonNullable<AskLabel['assumptions']> {
  if (Array.isArray(value)) return value.flatMap(assumptionsIn);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === 'assumptions' && Array.isArray(v)
      ? (v as GivenAssumption[]).flatMap((a) => (typeof a.label === 'string' ? [{ label: a.label, value: typeof a.percent === 'number' ? `${a.percent}%` : String(a.value), source: typeof a.source === 'string' ? a.source : '' }] : []))
      : assumptionsIn(v),
  );
}

const PROJECTION_TITLE = 'A projection, not a fact';
/** What of a pension is still to come, however it is put. */
const RETIREMENT = /\bretire(?:s|d|ment)?\b|\bpension (?:pot|income)\b|\bstate pension\b/i;

/**
 * The labels an answer carries. `steps`: this question's calls; `earlier`: those of the questions before it in
 * the conversation, since a follow-up can speak of what they found without asking again.
 *
 * - Self Assessment: whenever `self_assessment` was called in the conversation, even when it failed.
 * - Projection: whenever `projection` was called in the conversation; or a result has something projected in
 *   it (a pension's pot, a goal's date, where a budget is heading) and the answer uses it. That is when one of
 *   its figures is marked projected, or its words give a projected amount, however rounded, or speak of
 *   a time to come or of retiring (not "your pension pot is worth £81,000 today"): `said` is what it says, its
 *   text and its figures.
 */
export function labelsFor(steps: readonly Step[], earlier: readonly Step[] = [], figures: readonly Pick<AskFigure, 'projected'>[] = [], said = ''): AskLabel[] {
  const out: AskLabel[] = [];
  const every = [...earlier, ...steps];
  if (every.some((s) => s.tool === 'self_assessment')) out.push({ kind: 'self-assessment', title: CHECK_EVERYTHING_TITLE, text: SA_DISCLAIMER });
  const quoted = figuresIn(said);
  const ahead = withoutNamesOf(said, every)
    .split(/(?<=[.!?])\s+|\n/)
    .some((x) => speaksAhead(x) || (RETIREMENT.test(x) && !speaksOfNow(x)));
  const uses = (s: Step) => hasProjected(s) && (ahead || projectedAmounts(s).some((v) => quoted.some((f) => gives(f, Math.round(v * 100)))));
  if (every.some((s) => s.tool === 'projection') || figures.some((f) => f.projected) || (said && every.some(uses))) {
    const by = new Map(every.flatMap((s) => assumptionsIn(resultOf(s))).map((a) => [a.label, a]));
    const list = [...by.values()];
    out.push({
      kind: 'projection',
      title: PROJECTION_TITLE,
      text: `Any figure here for a day still to come is worked out by the app’s model, not something that has happened or will. It rests on ${list.length ? `these assumptions, any of which can be wrong: ${list.map((a) => `${a.label} ${a.value}${a.source ? ` (${a.source})` : ''}`).join('; ')}.` : 'the assumptions on the Assumptions page, any of which can be wrong.'}`,
      ...(list.length ? { assumptions: list } : {}),
    });
  }
  return out;
}

/** A label as a caveat, the part of an answer every page shows. */
export const captionOf = (l: Pick<AskLabel, 'title' | 'text'>): string => `${l.title}. ${l.text}`;

/** An answer as the model may be given it back in a follow-up: without what the app added to it. */
export function withoutLabels(a: AskAnswer): Omit<AskAnswer, 'labels'> {
  const { labels, ...rest } = a;
  const own = new Set((labels ?? []).map(captionOf));
  return { ...rest, caveats: rest.caveats.filter((c) => !own.has(c)) };
}
