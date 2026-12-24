// What the two forms of the Capital gains tab share: saying, to the eye and to a screen reader, what is still to put
// right after a try to save, and going to the first of it.

import { CircleAlert } from 'lucide-react';
import { useEffect, useState, type RefObject } from 'react';
import { plural } from '../../lib/format';

/** Counts the tries to save that failed: each puts the focus on the first field to put right. */
export function useFailedTries(form: RefObject<HTMLFormElement | null>): [number, () => void] {
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (tries) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [tries, form]);
  return [tries, () => setTries((n) => n + 1)];
}

/** How many fields are still to put right, announced again at each try. */
export function FormProblems({ count, tries }: { count: number; tries: number }) {
  if (!count) return null;
  return (
    <p key={tries} role="alert" className="flex gap-1.5 text-[13px] font-medium text-bad-ink">
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      Not saved: {plural(count, 'field')} to put right.
    </p>
  );
}
