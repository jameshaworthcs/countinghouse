// The process a spreadsheet is read in (xlsx.ts, `sheetRowsSafe` and `workbookSheetsSafe`): one reading, one
// answer, and it is over. Node strips the types itself, so our own import says `.ts`.

import { SHEET_LIMITS, sheetRows, workbookSheets, type WorkerAnswer, type WorkerInput } from './xlsx.ts';

process.once('message', (input) => {
  const { bytes, what, only, limits } = input as WorkerInput;
  Object.assign(SHEET_LIMITS, limits);
  let answer: WorkerAnswer;
  try {
    answer = { ok: true, value: what === 'rows' ? sheetRows(bytes, only) : workbookSheets(bytes) };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    answer = { ok: false, message: raw.length > 1000 ? `${raw.slice(0, 997)}…` : raw };
  }
  process.send!(answer, () => process.disconnect());
});
