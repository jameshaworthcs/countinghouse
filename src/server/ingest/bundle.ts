// How many forms a PDF holds. One file can have two payslips, a P60 from each of two jobs, or the same
// P60 printed twice, and a reader that looks for a label takes the first it finds: the second form
// would be dropped, or its lines added to the first's. So a reader is given one form at a time, and a
// PDF whose pages cannot all be accounted for is read by the model, never in part.

import { ExtractionSchema, type Extraction } from '../../shared/schema';
import type { PageText } from './govuk';

/** An amount, however it is printed: with its pence, a "£" or commas, or with its pence in a box of their own ("10,000 00", "80 10"). */
const AMOUNT = /\d[\d,]*\.\d{2}\b|£\s*\d|\d,\d{3}\b| {3,}\d+ {1,3}\d{2} *[pR]?$/m;

/** The forms read by rule, by words only each has, on one line or over several. Two kinds in one PDF are not one document. */
export const KINDS = {
  p60: /End\s+of\s+Year\s+Certificate/i,
  p45: /Details\s+of\s+employee\s+leaving\s+work/i,
  sa302: /Total\s+income\s+on\s+which\s+tax\s+is\s+due/i,
  payslip: /\bnet\s+pay(?:ment)?\b/i,
} as const;
export type FormKind = keyof typeof KINDS;
/**
 * The boxes of a form, whatever is in them. A page with one that no form was read from is a form this does not
 * know (its total under another name, or its label over two lines), not a page of words.
 */
const BOXES = /\bin\s+(?:this|previous)\s+employment|\btotal\s+for\s+(?:the\s+)?(?:tax\s+)?year\b|\btotal\s+(?:pay|tax)\s+to\s+date\b|\btax\s+code\s+at\s+leaving\b|\btotal\s+income\s+received\b|\bnet\s+pay\b/i;
/** Forms that are a page each: one that cannot be read by itself is not finished on the next. */
const ONE_PAGE: readonly FormKind[] = ['p60', 'p45'];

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
 * - With one of them there is one form. It is read from its own page, or, when that is not all of it (a
 *   payslip or a calculation over two pages), from the whole PDF.
 * - With more, each is on a page of its own, which `read` must read by itself.
 * - A page no form is read from has only words: no amount, none of a form's boxes, no title of another
 *   form, and no picture (it could be one of a form), as far as `pdfimages` can say.
 * Never two forms on one page, or one beside another kind's.
 */
export function eachForm<T>(text: PageText, kind: FormKind, marks: (page: PageText) => number, read: (form: PageText) => T | null): T[] | null {
  const pages = pagesOf(text);
  const [own, others] = [pages.filter((p) => marks(p)), pages.filter((p) => !marks(p))];
  if (!own.length || own.some((p) => marks(p) > 1)) return null;
  const whole = `${text.layout}\n${text.raw}`;
  if ((Object.keys(KINDS) as FormKind[]).some((k) => k !== kind && KINDS[k].test(whole))) return null;
  if (others.some((p) => p.pictures?.size !== 0)) return null;
  const onlyWords = others.every((p) => [p.layout, p.raw].every((t) => !AMOUNT.test(t) && !BOXES.test(t)));
  const each = own.map(read);
  if (each.every((f) => f !== null)) return onlyWords ? each : null;
  if (own.length > 1 || pages.length === 1 || ONE_PAGE.includes(kind)) return null;
  const one = read(text);
  return one === null ? null : [one];
}

/**
 * Forms without the ones printed again: the same form twice is one. `of` says which form it is, and `says`
 * what it says (everything, unless given); two that are the same one and say different things cannot both be
 * right, so there is no answer (null).
 */
export function withoutCopies(forms: readonly Extraction[], of: (form: Extraction) => string, says: (form: Extraction) => string = (f) => JSON.stringify(f)): Extraction[] | null {
  const seen = new Map<string, string>();
  const out: Extraction[] = [];
  for (const f of forms) {
    const [key, said] = [of(f), says(f)];
    const before = seen.get(key);
    if (before === undefined) {
      seen.set(key, said);
      out.push(f);
    } else if (before !== said) return null;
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
