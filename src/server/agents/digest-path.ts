// A place in a digest, in words a model can write and the app can follow: "focus.spending.total",
// "focus.categories.top[groceries].amount", "history[2026-10].spending". An entry of a list is named
// by its number or, better, by what identifies it (its id, month, name…), so nothing rests on a model
// counting entries. Used to look up what a review says a figure is from (known-figures.ts) and by the
// app's own reading tool (host-tools.ts).

/** What names an entry of a list, the most particular first. */
const NAMED_BY = ['id', 'accountId', 'month', 'key', 'name', 'payee', 'label', 'transactionId', 'payslipId', 'recordId', 'employmentId', 'payer', 'due', 'date', 'payDate', 'periodEnd', 'taxYear', 'kind'];
const MAX_PATH = 400;

export type PathStep = { key: string } | { entry: string };

export interface Found {
  /** The path as followed, entries by number: "focus.categories.top[2].amount". */
  path: string;
  /** The last field's name ("amount"), which says what kind of value it is. */
  key: string;
  value: unknown;
}

/** A path's steps, or null when it is not one. "digest." or "$." in front is let go. */
export function parsePath(text: string): PathStep[] | null {
  const t = text
    .trim()
    .replace(/^(?:\.\/)?digest(?:\.json)?(?=[.[:#\s]|$)[.:#\s]*/i, '')
    .replace(/^\$\.?/, '');
  if (t.length > MAX_PATH || t.includes('\0')) return null;
  const steps: PathStep[] = [];
  const re = /\s*(?:\[([^\]]+)\]|\.?([^.[\]]+))/y;
  let at = 0;
  while (at < t.length) {
    re.lastIndex = at;
    const m = re.exec(t);
    if (!m) return null;
    at = re.lastIndex;
    const step = (m[1] ?? m[2]!).trim();
    if (!step) return null;
    steps.push(m[1] !== undefined ? { entry: step.replace(/^(['"])(.*)\1$/, '$2') } : { key: step });
  }
  return steps;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const said = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().toLowerCase() : undefined);

/** The entries of a list a step names: by number, by "field=value", or by what identifies one. */
function entriesOf(list: unknown[], name: string): number[] {
  if (/^\d+$/.test(name) && Number(name) < list.length) return [Number(name)];
  const eq = /^(\w+)\s*={1,2}\s*(.+)$/.exec(name);
  const want = (eq ? eq[2]! : name).replace(/^(['"])(.*)\1$/, '$2').trim().toLowerCase();
  const fields = eq ? [eq[1]!] : NAMED_BY;
  // The most particular field that names one wins: "rent" is the category's id before anything's label.
  for (const f of fields) {
    const hits = list.flatMap((v, i) => (isRecord(v) && Object.hasOwn(v, f) && said(v[f]) === want ? [i] : []));
    if (hits.length) return hits;
  }
  return [];
}

/** Every place a path leads to (more than one only when a name fits several entries of a list); none when it leads nowhere. */
export function lookUp(root: unknown, path: string): Found[] {
  const steps = parsePath(path);
  if (!steps) return [];
  let here: Found[] = [{ path: '', key: '', value: root }];
  for (const s of steps) {
    here = here.flatMap((h): Found[] => {
      const name = 'key' in s ? s.key : s.entry;
      if (Array.isArray(h.value)) return entriesOf(h.value, name).map((i) => ({ path: `${h.path}[${i}]`, key: h.key, value: (h.value as unknown[])[i] }));
      if (isRecord(h.value) && Object.hasOwn(h.value, name)) return [{ path: h.path ? `${h.path}.${name}` : name, key: name, value: h.value[name] }];
      return [];
    });
    if (!here.length) return [];
  }
  return here;
}
