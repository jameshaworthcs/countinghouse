// Fund names as statements and apps print them: the same fund under a full name, a name cut short
// on a narrow screen ("HSBC FTSE 100 Index Accum…"), or a name with the app's own type label added
// after the cut ("Fidelity Index Emerging Mar… Accumulation Fund").

/** A name reduced to letters and digits, for comparing. */
export function fundKey(name: string): string {
  return name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
}

/** The part of a name before an ellipsis ("…" or "..."), when it was cut short; otherwise null. */
export function cutShort(name: string): string | null {
  const i = name.search(/…|\.{3}/);
  return i > 0 ? fundKey(name.slice(0, i)) : null;
}

/**
 * The same fund by name: equal names, a name cut short that begins the other, or a shorter name
 * that begins a longer one (12+ characters, so "HSBC" alone never matches every HSBC fund).
 */
export function sameFundName(a: string, b: string): boolean {
  const x = fundKey(a);
  const y = fundKey(b);
  if (x === y) return true;
  for (const [cut, full] of [
    [cutShort(a), y],
    [cutShort(b), x],
  ] as const) {
    if (cut && cut.length >= 8 && full.startsWith(cut)) return true;
  }
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 12 && long.startsWith(short);
}

/** Of two names for one fund, the one to keep: never a name cut short, else the longer. */
export function fullerName(a: string, b: string): string {
  if (cutShort(a) && !cutShort(b)) return b;
  if (cutShort(b) && !cutShort(a)) return a;
  return b.length > a.length ? b : a;
}

/** Words that say what kind of security it is, and not which: a name has them or leaves them out. */
const KIND_WORDS = new Set(['plc', 'ltd', 'limited', 'llc', 'corp', 'corporation', 'co', 'company', 'the', 'of', 'and', 'ord', 'ordinary', 'shs', 'share', 'shares', 'stock', 'unit', 'units', 'class', 'fund', 'fd', 'funds', 'trust', 'tst', 'etf', 'ucits', 'icvc', 'oeic', 'npv', 'gbp', 'gbx', 'usd', 'eur']);
/** And which of a fund's classes: one that pays its income out is another security than one that keeps it. */
const KEEPS = /^acc(?:um(?:ulation|ulating|ul)?)?$/;
const PAYS = /^(?:inc(?:ome)?|dist(?:ributing|ribution)?)$/;

/** Whether a word is another cut short: as it begins, or by some of its letters in turn from its first ("hldgs"). */
function shortFor(short: string, full: string): boolean {
  if (short === full) return true;
  if (/\d/.test(short + full) || short.length < 2 || short.length >= full.length || short[0] !== full[0]) return false;
  let at = 0;
  for (const c of full) if (c === short[at]) at++;
  return at === short.length;
}

/**
 * One security's name written two ways: every word of the shorter that says which it is has its own in the other,
 * whole or cut short, in any order ("EX WIDGETS ORD 1P", "Example Widgets plc"). Two words at least, or all there are;
 * one word, or a manager's name they share, is not enough. For names with nothing better to tell them by.
 */
export function likeFundName(a: string, b: string): boolean {
  if (sameFundName(a, b)) return true;
  const read = (name: string) => {
    const words = name.toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter((w) => w && !/^\d+p$/.test(w));
    return { which: words.filter((w) => !KIND_WORDS.has(w) && !KEEPS.test(w) && !PAYS.test(w)), keeps: words.some((w) => KEEPS.test(w)), pays: words.some((w) => PAYS.test(w)) };
  };
  const [x, y] = [read(a), read(b)];
  if ((x.keeps && y.pays) || (x.pays && y.keeps)) return false;
  const [fewer, more] = x.which.length <= y.which.length ? [x.which, y.which] : [y.which, x.which];
  if (!fewer.length || (fewer.length < 2 && more.length > 1)) return false;
  const left = [...more];
  return fewer.every((w) => {
    const i = [left.indexOf(w), left.findIndex((m) => shortFor(w, m) || shortFor(m, w))].find((n) => n >= 0) ?? -1;
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  });
}
