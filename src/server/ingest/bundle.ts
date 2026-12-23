// How many forms a PDF holds. One file can have two payslips, a P60 from each of two jobs, or the same
// P60 printed twice, and a reader that looks for a label takes the first it finds: the second form
// would be dropped, or its lines added to the first's. So a reader is given one form at a time, and a
// PDF whose pages cannot all be accounted for is read by the model, never in part.

import { ExtractionSchema, type Extraction } from '../../shared/schema';
import type { PageText } from './govuk';

const AMOUNT = /\d[\d,]*\.\d{2}\b|£\s*\d/;

/** The forms read by rule, by words only each has. Two kinds in one PDF are not one document. */
const KINDS = {
  p60: /End of Year Certificate/i,
  p45: /Details of employee leaving work/i,
  sa302: /Total income on which tax is due/i,
  payslip: /\bnet pay(?:ment)?\b|\bNET\s*\n\s*PAY\b/i,
} as const;
export type FormKind = keyof typeof KINDS;

/** A PDF's text page by page. pdftotext ends every page with a form feed, the last one too. */
function pagesOf(text: PageText): PageText[] {
  const split = (t: string) => t.replace(/\f[^\S\f]*$/, '').split('\f');
  const [layout, raw] = [split(text.layout), split(text.raw)];
  return layout.map((l, i) => ({ layout: l, raw: raw[i] ?? '', ...(text.pictures ? { pictures: new Set(text.pictures.has(i + 1) ? [1] : []) } : {}) }));
}

/** How many times one of these is in a page's text. Its words can be whole in either: columns split "NET PAY" in one. */
export const timesOn = (re: RegExp) => (page: PageText): number => {
  const count = (t: string) => [...t.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))].length;
  return Math.max(count(page.layout), count(page.raw));
};

/**
 * Each form of one kind a PDF holds, in order; null when it holds none, or when any of it is not
 * accounted for. `marks` counts something printed once on every form (its total's line).
 * - With one of them there is one form. It is read from its own page, or, when that is not all of it,
 *   from the whole PDF.
 * - With more, each is on a page of its own, which `read` must read by itself.
 * - A page no form is read from has only words: no amount, no title of another form, and no picture (it
 *   could be one of a form), as far as `pdfimages` can say.
 * Never two forms on one page, or one beside another kind's.
 */
export function eachForm<T>(text: PageText, kind: FormKind, marks: (page: PageText) => number, read: (form: PageText) => T | null): T[] | null {
  const pages = pagesOf(text);
  const [own, others] = [pages.filter((p) => marks(p)), pages.filter((p) => !marks(p))];
  if (!own.length || own.some((p) => marks(p) > 1)) return null;
  const whole = `${text.layout}\n${text.raw}`;
  if ((Object.keys(KINDS) as FormKind[]).some((k) => k !== kind && KINDS[k].test(whole))) return null;
  if (others.some((p) => p.pictures?.size !== 0)) return null;
  const onlyWords = others.every((p) => !AMOUNT.test(p.layout) && !AMOUNT.test(p.raw));
  const each = own.map(read);
  if (each.every((f) => f !== null)) return onlyWords ? each : null;
  if (own.length > 1 || pages.length === 1) return null;
  const one = read(text);
  return one === null ? null : [one];
}

/**
 * Forms without the ones printed again: the same form twice is one. `of` says which form it is; two that
 * are the same one and say different things cannot both be right, so there is no answer (null).
 */
export function withoutCopies(forms: readonly Extraction[], of: (form: Extraction) => string): Extraction[] | null {
  const seen = new Map<string, string>();
  const out: Extraction[] = [];
  for (const f of forms) {
    const [key, says] = [of(f), JSON.stringify(f)];
    const before = seen.get(key);
    if (before === undefined) {
      seen.set(key, says);
      out.push(f);
    } else if (before !== says) return null;
  }
  return out;
}

/** Several forms of one kind as one document's reading: each with its own employer, figures and dates. */
export function together(forms: readonly Extraction[], printed: number): Extraction {
  const [first] = forms;
  const again = printed - forms.length;
  const copies = again ? [`${again === 1 ? 'One is' : `${again} are`} printed again in this PDF, the same in every figure, and counted once.`] : [];
  if (forms.length === 1) return copies.length ? { ...first!, notes: [...first!.notes, ...copies] } : first!;
  const names = new Set(forms.map((f) => f.institutionName));
  return ExtractionSchema.parse({
    ...first!,
    institutionName: names.size === 1 ? first!.institutionName : null,
    documentDate: forms.map((f) => f.documentDate).filter((d) => d !== null).sort().at(-1) ?? null,
    figures: forms.flatMap((f) => f.figures),
    hmrc: forms.flatMap((f) => f.hmrc),
    payslips: forms.flatMap((f) => f.payslips),
    printed: forms.flatMap((f) => f.printed).slice(0, 400),
    notes: [`This PDF has ${forms.length} of them, each read from its own page.`, ...forms.flatMap((f) => f.notes), ...copies],
    confidence: forms.every((f) => f.confidence === 'high') ? 'high' : 'medium',
  });
}
