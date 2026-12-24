// A percentage as it is typed. Nothing typed is dropped on the way: a field that kept only the digits
// would read "1e2" as 12 and "-5" as 5, and save it.

/** Its number; undefined while nothing is typed, null when what is typed is no number. "12.5%" and "12." are; "1.2.3", "1e2" and "-5" are not. */
export function percentOf(text: string): number | undefined | null {
  const t = text.replace(/\s*%\s*$/, '').trim();
  if (!t) return /%/.test(text) ? null : undefined;
  return /^(?:\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : null;
}
