import { Button } from '../../components/ui';
import { cn } from '../../lib/format';

/** The same settings, whatever order their keys are in. */
export const sameSettings = (a: unknown, b: unknown): boolean => {
  const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x.localeCompare(y)).map(([k, x]) => [k, sorted(x)])) : v);
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
};

/**
 * Save, with what is not saved yet said plainly: while anything is changed, the bar stays in view
 * at the foot of the screen with Undo beside Save, so a switch turned on is not left unsaved.
 */
export function SaveBar({ dirty, saving, blocked, label = 'Save', onSave, onUndo }: { dirty: boolean; saving: boolean; blocked?: boolean; label?: string; onSave: () => void; onUndo: () => void }) {
  return (
    <div data-foot-bar={dirty || undefined} className={cn('flex flex-wrap items-center justify-end gap-2', dirty && 'sticky bottom-3 z-20 rounded-xl border border-line bg-panel px-4 py-3 shadow-card')}>
      {dirty && <span className="mr-auto text-[13px] font-medium text-warn-ink">Unsaved changes</span>}
      {dirty && (
        <Button variant="secondary" onClick={onUndo}>
          Undo
        </Button>
      )}
      <Button variant="primary" saves loading={saving} disabled={blocked} onClick={onSave}>
        {label}
      </Button>
    </div>
  );
}
