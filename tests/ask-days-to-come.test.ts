// Ask's look-ups of what is so give nothing for a day still to come: today's balance is not January's, a month that has
// not begun has no figures, and no document is missing for days that have not happened. The demo's invented data only.

import { afterAll, beforeAll, expect, it } from 'vitest';
import { openDemo, type Demo } from '../eval/demo';
import { runTool, type AskTool } from '../src/server/ask-tools';
import { HostToolError } from '../src/server/models/tool-loop';
import { addDays, addMonths, today } from '../src/shared/dates';

let demo: Demo;
beforeAll(async () => {
  demo = await openDemo();
}, 60_000);
afterAll(() => demo?.close());

const run = (tool: AskTool, args: Record<string, unknown>, defaults = {}) => runTool(demo.store, demo.analytics, tool, args, defaults);
const refused = (tool: AskTool, args: Record<string, unknown>, says: RegExp) => {
  expect(() => run(tool, args)).toThrow(HostToolError);
  expect(() => run(tool, args)).toThrow(says);
};

it('gives no balance for a day to come, and today’s as today’s', () => {
  refused('balances', { on: addDays(today(), 1) }, /on must be today or before, YYYY-MM-DD/);
  refused('balances', { on: addMonths(today(), 2) }, /has no balance yet/);
  expect(run('balances', { on: today() }).result).toEqual(run('balances', {}).result);
  expect(run('balances', { on: addDays(today(), -30) }).result).toMatchObject({ on: addDays(today(), -30) });
});

it('gives no figures for a month that has not begun, as the month’s page does', () => {
  refused('month', { month: addMonths(today(), 2).slice(0, 7) }, /not after this one/);
  refused('month', { from: addMonths(today(), 2) }, /not after this one/);
  expect(run('month', { month: today().slice(0, 7) }).result).toEqual(run('month', {}).result);
});

it('counts no day after today as one with data missing', () => {
  const from = addDays(today(), -60);
  type Coverage = { period: { from: string; to: string }; accountsWithMissingDays: { missing: { from: string; to: string }[] }[] };
  const ahead = run('coverage', { from, to: addMonths(today(), 3) });
  expect((ahead.result as Coverage).accountsWithMissingDays.flatMap((a) => a.missing).filter((m) => m.to > today())).toEqual([]);
  // The same answer as to today, whose days it is about.
  expect(ahead).toEqual(run('coverage', { from, to: today() }));
  expect((ahead.result as Coverage).period).toEqual({ from, to: today() });
  refused('coverage', { from: addDays(today(), 1), to: addMonths(today(), 3) }, /from must be today or before/);
});
