// How a spreadsheet was read, and the other way it can be.

import type { ImportView } from '../../shared/api';
import { isModelEngine } from '../../shared/enums';
import { api, useApiMutation } from '../lib/api';
import { Button } from './ui';

/**
 * A spreadsheet is read one of two ways: its first table mapped like a CSV, or, when it is not a list
 * of payments (a timesheet, a sheet a month), every sheet read by Claude like a document.
 */
export function SheetReadAs({ rec }: { rec: ImportView }) {
  const byClaude = isModelEngine(rec.extraction.engine);
  const redo = useApiMutation(() => api(`/imports/${rec.id}/reprocess`, { body: { readAs: byClaude ? 'columns' : 'document' } }));
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-line bg-panel px-5 py-3 text-[13px] text-ink-2">
      <span className="min-w-0 flex-1">{byClaude ? 'Every sheet was read by the agent, as this spreadsheet is not a list of payments.' : 'Its first table is read as a list of payments, column by column.'}</span>
      <Button size="sm" variant="secondary" loading={redo.isPending} onClick={() => redo.mutate(undefined)}>
        {byClaude ? 'Map its columns instead' : 'Read it with the agent instead'}
      </Button>
      {redo.error && <span role="alert" className="w-full text-bad-ink">{redo.error.message}</span>}
    </div>
  );
}
