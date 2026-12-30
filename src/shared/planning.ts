// The Planning Lab's engines (docs/FORMULAS.md §23): pure and deterministic, run in the browser on every
// change of an input and in the tests. A scenario is a temporary layer over your data and assumptions:
// GET /api/planning/defaults gives where it starts, an address holds what you changed, and nothing is stored.

import type { AssumptionInUse } from './api';
import type { ISODate } from './dates';
import type { PlanningInputs } from './planning-lab/link';

export * from './planning-lab/debt';
export * from './planning-lab/drawdown';
export * from './planning-lab/link';
export * from './planning-lab/lisa';
export * from './planning-lab/tax';

/** Said on every tab, with every result. */
export const PLANNING_DISCLAIMER = 'Arithmetic on assumptions, not financial or tax advice.';

/** Where a tab's starting figures came from, in words, and what is missing. */
export interface PlanningSeed {
  notes: string[];
}

/** GET /api/planning/defaults: where each tab starts, from your own accounts, records and assumptions. */
export interface PlanningDefaults {
  on: ISODate;
  /** Yours, when Settings has it: pension, State Pension and Lifetime ISA ages go by it. */
  dateOfBirth: ISODate | null;
  /** When your State Pension starts, as Investments has it: HMRC's forecast, else the timetable. Null when neither says. */
  statePensionFrom: ISODate | null;
  inputs: PlanningInputs;
  seeds: { tax: PlanningSeed; drawdown: PlanningSeed; lisa: PlanningSeed; debt: PlanningSeed };
  /** Whether your data has any: a tab with none still works, on figures you give it. */
  has: { lisa: boolean; debts: boolean };
  assumptions: { drawdown: AssumptionInUse[]; lisa: AssumptionInUse[]; debt: AssumptionInUse[] };
}
