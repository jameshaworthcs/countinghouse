// Ask 5 (src/server/ask-views.ts, ask-labels.ts): the seven tools that give a page's own figures. Each is
// offered only when it has something, stays within what Ask gives a model, says what the app says, and
// never names an identifier or a company's books; and the app itself says what an answer must carry: the
// Self Assessment disclaimer, and that a projection is one. The demo's invented data only; no model.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDemo, type Demo } from '../eval/demo';
import { askAnswer, askCall } from '../eval/ask-eval';
import { only, useModel } from '../eval/harness';
import { scripted, scriptedMeta } from '../eval/scripted';
import { AskService, stepSchema, systemPrompt, toAnswer } from '../src/server/ask';
import { fitResult, markFigures, speaksAhead } from '../src/server/ask-figures';
import { captionOf, labelsFor } from '../src/server/ask-labels';
import { ASK_TOOLS, runTool, TOOL_ARGS_SCHEMA, TOOL_HELP, toolsFor } from '../src/server/ask-tools';
import { runView, SECTIONS, VIEW_TOOLS, type ViewTool } from '../src/server/ask-views';
import { Analytics } from '../src/server/analytics';
import { transactionId } from '../src/server/ids';
import { checkHostTools, HOST_TOOLS, HostToolError } from '../src/server/models/tool-loop';
import type { UnifiedModelRequest } from '../src/server/models/types';
import { SessionLog } from '../src/server/sessions';
import { Store } from '../src/server/store';
import type { AskStep } from '../src/shared/ask';
import { addDays, addMonths, today } from '../src/shared/dates';
import { CHECK_EVERYTHING_TITLE, SA_DISCLAIMER } from '../src/shared/disclaimers';
import { sumMoney } from '../src/shared/money';
import { AccountSchema, TransactionSchema } from '../src/shared/schema';

const LIMIT = 12_000;
const each = VIEW_TOOLS.flatMap((tool) => SECTIONS[tool].map((section) => [tool, section] as const));

let demo: Demo;
beforeAll(async () => {
  demo = await openDemo();
}, 60_000);
afterAll(() => demo?.close());

const result = <T = Record<string, never>>(tool: ViewTool, args: Record<string, unknown> = {}) => runTool(demo.store, demo.analytics, tool, args).result as T;
const step = (tool: string, result: unknown, o: Partial<AskStep> = {}): AskStep => ({ n: 1, at: '', why: '', tool, args: {}, ms: 0, said: '', resultText: `Result of step 1 (${tool}):\n${JSON.stringify(result)}`, ...o });

// ─── What the model may call ─────────────────────────────────────────────────────────────────────

describe('the tools', () => {
  it('are seven more, on Ask’s own list and no other task’s', () => {
    expect([...VIEW_TOOLS]).toEqual(['investments', 'tax_year', 'self_assessment', 'pay', 'projection', 'commitments', 'plans']);
    expect(HOST_TOOLS.ask).toEqual([...ASK_TOOLS]);
    for (const name of VIEW_TOOLS) {
      expect(() => checkHostTools([{ name }], 'ask')).not.toThrow();
      for (const task of ['monthly-review', 'insights-after-import', 'read-document'] as const) expect(() => checkHostTools([{ name }], task), `${name} for ${task}`).toThrow(/not one of the app's tools/);
    }
  });

  it('take flat arguments, every one there and null when not used, as a local model’s grammar needs', () => {
    const props = TOOL_ARGS_SCHEMA.properties as Record<string, { type: string[]; enum?: unknown[]; items?: { type: string } }>;
    expect([...TOOL_ARGS_SCHEMA.required].sort()).toEqual(Object.keys(props).sort());
    for (const [k, p] of Object.entries(props)) {
      expect(p.type, k).toContain('null');
      expect(p.type, k).not.toContain('object');
      if (p.items) expect(p.items.type, k).toBe('string');
    }
    expect(props.section!.enum).toEqual(expect.arrayContaining(['summary', 'holdings', 'isa', 'boxes', 'payslips', 'assumptions', 'recurring', 'goals', null]));
    expect(JSON.stringify(stepSchema())).toContain('"self_assessment"');
  });

  it('are offered only when there is something to give', async () => {
    expect(toolsFor(demo.store, demo.analytics)).toEqual([...ASK_TOOLS]);
    const store = await Store.open(path.join(demo.dir, 'empty'), { watch: false });
    try {
      expect(toolsFor(store).filter((t) => (VIEW_TOOLS as readonly string[]).includes(t))).toEqual([]);
      const prompt = systemPrompt(8, toolsFor(store));
      for (const t of VIEW_TOOLS) expect(prompt).not.toContain(TOOL_HELP[t]);
      expect(prompt).not.toMatch(/The future:|tools with sections/);
      await store.setBudgets(demo.store.budgets.slice(0, 1), 'a budget');
      expect(store.budgets).toHaveLength(1);
      expect(toolsFor(store).filter((t) => (VIEW_TOOLS as readonly string[]).includes(t))).toEqual(['plans']);
    } finally {
      store.stopWatching();
    }
  });

  it('say what is wrong with a call, for the model to put right', () => {
    const bad = (tool: ViewTool, args: Record<string, unknown>, says: RegExp) => {
      expect(() => runTool(demo.store, demo.analytics, tool, args), `${tool} ${JSON.stringify(args)}`).toThrow(HostToolError);
      expect(() => runTool(demo.store, demo.analytics, tool, args)).toThrow(says);
    };
    bad('plans', { section: 'boxes' }, /plans has the sections summary, budgets, goals, not "boxes"/);
    bad('tax_year', { taxYear: 'last year' }, /must be a tax year, like "2025\/26"/);
    bad('pay', { taxYear: '2025/28' }, /must be a tax year/);
    bad('projection', { on: addDays(today(), -1) }, /must be a day after today/);
    bad('projection', { on: '2999-01-01' }, /40 years at most/);
    bad('projection', { scenario: 'best' }, /scenario must be one of "recent"/);
    bad('plans', { month: addMonths(today(), 2).slice(0, 7) }, /not after this one/);
    bad('investments', { accounts: ['current-account'] }, /None of these accounts is an investment/);
    bad('investments', { accounts: ['no-such'] }, /No account with the id/);
  });
});

// ─── What they give ──────────────────────────────────────────────────────────────────────────────

describe('what they give', () => {
  it.each(each)('%s, %s: a summary line, a page to check it on, and whole within the limit', (tool, section) => {
    const r = runTool(demo.store, demo.analytics, tool, { section });
    const text = JSON.stringify(r.result);
    expect(text.length).toBeLessThan(LIMIT);
    // Ask has nothing left to cut.
    expect(fitResult(r.result, LIMIT)).toBe(text);
    expect(r.summary).toMatch(/\S/);
    expect(r.href).toMatch(/^\/(investments|accounts|tax|assumptions|projections|spending)/);
    expect(text).not.toMatch(/undefined|NaN|\[object/);
  });

  it('the summary is what comes with no section', () => {
    for (const tool of VIEW_TOOLS) expect(result(tool)).toEqual(result(tool, { section: 'summary' }));
  });

  it('is what the app’s own pages work out', () => {
    const { analytics } = demo;
    const inv = analytics.investments();
    expect(result('investments')).toMatchObject({ totals: { value: inv.totals.value, paidIn: inv.totals.contributions, growth: inv.totals.growth, annualCharges: inv.totals.annualCharges } });
    const isa = inv.accounts.find((a) => a.id === 'stocks-isa')!;
    expect(result('investments', { accounts: ['stocks-isa'], section: 'returns' })).toMatchObject({ totals: { value: isa.value, growth: isa.growth }, accounts: [{ id: 'stocks-isa', growth: isa.growth, yearlyReturnPercent: Math.round(isa.xirr! * 10_000) / 100 }] });
    const al = analytics.allowances();
    expect(result('tax_year')).toMatchObject({ taxYear: al.taxYear.label, isa: { used: al.isa.used, remaining: al.isa.remaining }, pension: { remaining: al.pension.remaining }, savings: { interest: al.savings.interest } });
    const sa = analytics.selfAssessment(result<{ taxYear: string }>('self_assessment').taxYear);
    const owed = sa.taxReturn!.owed;
    expect(sa.taxYear.end < today()).toBe(true);
    expect(result('self_assessment')).toMatchObject({ finished: true, tax: { forTheYear: owed.liability, takenOffAlready: owed.deductedAtSource, balance: owed.balance }, stillNeededCount: sa.taxReturn!.readiness.blockers.length });
    const pay = analytics.pay();
    const months = pay.employers.flatMap((e) => e.months.filter((m) => m.status !== 'no-payslip'));
    expect(result('pay')).toMatchObject({ totals: { payslipsCount: months.length, gross: sumMoney(months.map((m) => m.gross ?? 0)), tax: sumMoney(months.map((m) => m.tax ?? 0)) } });
    const active = analytics.recurring().filter((r) => r.active);
    expect(result('commitments')).toMatchObject({ regularPaymentsCount: active.length, costPerMonth: sumMoney(active.map((r) => r.monthlyCost)) });
    const budgets = analytics.budgets();
    expect(result<{ budgets: { name: string; spent: number; left: number }[] }>('plans').budgets.map((b) => [b.name, b.spent, b.left])).toEqual(budgets.lines.map((l) => [l.name, l.spent, l.left]));
  });

  it('a projection is on the day asked for, or five years on, with its low, high and every assumption', () => {
    const on = addMonths(today(), 24);
    const p = result<{ projected: { on: string; netWorth: { median: number; low: number; high: number } }; assumptions: { label: string }[]; today: { netWorth: { total: number } } }>('projection', { on, scenario: 'recent' });
    expect(p.projected.on >= on && p.projected.on <= addDays(on, 31)).toBe(true);
    expect(p.projected.netWorth.low).toBeLessThan(p.projected.netWorth.median);
    expect(p.projected.netWorth.high).toBeGreaterThan(p.projected.netWorth.median);
    expect(p.assumptions.map((a) => a.label)).toEqual(demo.analytics.projections({ months: 60 }).assumptions.map((a) => a.label));
    const five = result<{ projected: { on: string } }>('projection').projected.on;
    expect(Math.abs(Date.parse(five) - Date.parse(addMonths(today(), 60)))).toBeLessThan(45 * 86_400_000);
  });

  it('gives no identifier: not a PAYE reference, a payroll or account number, nor a document’s id', () => {
    const { store } = demo;
    const secrets = [
      ...store.employments.flatMap((e) => [e.payeReference, ...(e.payrollNumbers ?? [])]),
      ...store.figures.map((f) => f.payerReference),
      ...store.agreements.map((a) => a.reference),
      ...store.imports.map((i) => i.documentId),
      ...store.allAccounts.map((a) => a.last4 && `"${a.last4}"`),
    ].filter((x): x is string => Boolean(x));
    expect(secrets.length).toBeGreaterThan(3);
    for (const [tool, section] of each) {
      const text = JSON.stringify(result(tool, { section }));
      for (const s of new Set(secrets)) expect(text.includes(s), `${s} in ${tool} ${section}`).toBe(false);
      expect(text, `${tool} ${section}`).not.toMatch(/\b(?:tx|doc|fig|res|asm|bal|hld|imp)_[0-9a-f]{8}/);
    }
  });

  it('however much there is, stays within the limit by whole rows, with what is left out counted', () => {
    // The demo's own figures with every list forty times as long: more than anyone has.
    const longer = <T,>(v: T, key = ''): T => {
      if (Array.isArray(v)) {
        const list = v.map((x) => longer(x as unknown));
        return (list.length && typeof list[0] === 'object' && !['scenarios', 'series', 'points'].includes(key) ? Array.from({ length: 40 }, () => list).flat() : list) as T;
      }
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, longer(x as unknown, k)])) as T;
      return v;
    };
    const a = demo.analytics;
    const analytics = {
      engine: a.engine,
      investments: () => longer(a.investments()),
      allowances: (y?: string) => longer(a.allowances(y)),
      selfAssessment: (y?: string) => longer(a.selfAssessment(y)),
      pay: (y?: string) => longer(a.pay(y)),
      earned: () => a.earned(),
      projections: (o: object) => longer(a.projections(o)),
      recurring: () => longer({ list: a.recurring() }).list,
      budgets: (m?: string) => longer(a.budgets(m)),
      goals: () => longer(a.goals()),
    } as unknown as Analytics;
    let counted = 0;
    for (const [tool, section] of each) {
      const { result: r } = runView(demo.store, analytics, tool, { section }, undefined);
      const text = fitResult(r, LIMIT);
      expect(text.length, `${tool} ${section}`).toBeLessThanOrEqual(LIMIT);
      expect(() => JSON.parse(text) as unknown).not.toThrow();
      if (/LeftOut":\d|"cut":\[/.test(text)) counted++;
      // Its totals are there whatever was left out.
      for (const k of ['totals', 'isa', 'tax', 'projected', 'costPerMonth']) if (k in r) expect(JSON.parse(text)).toHaveProperty(k);
    }
    expect(counted).toBeGreaterThan(10);
  });
});

// ─── Yours alone ─────────────────────────────────────────────────────────────────────────────────

it('a company’s own account changes nothing any of them says', async () => {
  const other = await openDemo();
  try {
    const company = other.store.companies[0]!.id;
    const all = () => each.map(([tool, section]) => JSON.stringify(runTool(other.store, other.analytics, tool, { section }).result));
    const before = all();
    const stamp = '2026-01-01T00:00:00+00:00';
    await other.store.upsertAccount(AccountSchema.parse({ id: 'studio-second', name: 'Studio Second Account', type: 'savings', companyId: company, includeInNetWorth: false, institutionId: 'example-bank', createdAt: stamp, updatedAt: stamp }));
    const row = (date: string, amount: number, description: string, category: string) => TransactionSchema.parse({ id: transactionId('studio-second', date, amount, description, 0), accountId: 'studio-second', date, amount, currency: 'GBP', description, category, categorisedBy: 'user', source: {}, createdAt: stamp });
    await other.store.addTransactions(Array.from({ length: 12 }, (_, i) => addMonths(`${today().slice(0, 7)}-01`, -i)).flatMap((d) => [row(d, -777.77, 'STUDIO HOSTING LTD', 'software'), row(d, 333.33, 'GROSS INTEREST', 'interest'), row(d, 5555.55, 'EXAMPLE STUDIO LTD SALARY', 'salary')]), 'company rows');
    expect(all()).toEqual(before);
    expect(() => runTool(other.store, other.analytics, 'investments', { accounts: ['studio-second'] })).toThrow(/No account with the id/);
  } finally {
    await other.close();
  }
}, 60_000);

// ─── What the app says itself ────────────────────────────────────────────────────────────────────

describe('a projected figure', () => {
  const projection = () => step('projection', result('projection'));
  const median = () => result<{ projected: { netWorth: { median: number } } }>('projection').projected.netWorth.median;
  const written = (n: number) => `£${n.toLocaleString('en-GB')}`;

  it('is never marked computed, and says it is projected; nor is today’s, as a projection gives it', () => {
    const now = result<{ today: { cash: number } }>('projection').today.cash;
    const [a, b, c] = markFigures([{ label: 'Net worth in five years', value: written(median()), step: 1 }, { label: 'Projected net worth', value: written(median()), step: 1 }, { label: 'Cash', value: written(now), step: 1 }], [projection()]);
    expect(a).toMatchObject({ computed: false, projected: true, label: 'Net worth in five years (projected)' });
    expect(b).toMatchObject({ computed: false, projected: true, label: 'Projected net worth' });
    expect(c).toMatchObject({ computed: false, projected: true });
    // One the app did not give is the model's own still.
    expect(markFigures([{ label: 'Net worth', value: '£1', step: 1 }], [projection()])[0]).toEqual({ label: 'Net worth', value: '£1', step: 1, computed: false });
  });

  it('under a projected field of any other tool is one too, dates and all, beside figures that are computed', () => {
    const goals = result<{ goals: { name: string; saved: number; projected: { reachedBy?: string } }[] }>('plans', { section: 'goals' });
    const g = goals.goals.find((x) => x.projected.reachedBy)!;
    const [saved, by] = markFigures([{ label: 'Saved', value: `£${g.saved}`, step: 1 }, { label: 'Reached', value: g.projected.reachedBy!, step: 1 }], [step('plans', goals)]);
    expect(saved).toMatchObject({ computed: true });
    expect(saved!.projected).toBeUndefined();
    expect(by).toMatchObject({ computed: false, projected: true, label: 'Reached (projected)' });
  });

  it('that is also a figure of now is still projected, when it speaks of a time to come', () => {
    const later = new Date().getFullYear() + 5;
    const now = step('balances', { netWorth: { total: 250_000 } }, { href: '/accounts' });
    const then = step('projection', { today: { netWorth: { total: 240_000 } }, projected: { on: `${later}-12-23`, netWorth: { median: 250_000, low: 1, high: 2 } } }, { n: 2, href: '/projections' });
    const mark = (label: string, at: number | null, value = '£250,000') => markFigures([{ label, value, step: at }], [now, then])[0]!;
    for (const label of [`Projected net worth in ${later}`, 'Net worth in five years', `Net worth by 23 December ${later}`, 'Expected net worth']) {
      expect(mark(label, null), label).toMatchObject({ computed: false, projected: true, href: '/projections' });
    }
    // Named the wrong step, one that says it is projected is found where it is projected.
    expect(mark(`Projected net worth in ${later}`, 1)).toMatchObject({ computed: false, projected: true, href: '/projections' });
    expect(mark('Net worth', null)).toMatchObject({ computed: true });
    expect(mark('Net worth today', 1)).toMatchObject({ computed: true });
    // Said to be a projection where nothing projects it, it is the model's own, never the app's.
    const own = markFigures([{ label: 'Forecast net worth', value: '£250,000', step: 1 }], [now])[0]!;
    expect(own).toMatchObject({ computed: false });
    expect(own.projected).toBeUndefined();
  });

  it('a budget all spent already, and a goal that needs what is going in, are projected when they say so', () => {
    const plans = step('plans', { month: today().slice(0, 7), budgets: [{ name: 'Rent', budget: 900, spent: 850, left: 50, projected: { monthEnd: 850 } }], goals: [{ name: 'Flat', saved: 1000, goingInPerMonth: 200, projected: { neededMorePerMonth: 200 } }] });
    const mark = (label: string, value: string) => markFigures([{ label, value, step: 1 }], [plans])[0]!;
    for (const [label, value] of [['Projected rent at the end of the month', '£850.00'], ['Rent by the end of the month', '£850'], ['Projected extra needed a month', '£200']] as const) expect(mark(label, value), label).toMatchObject({ computed: false, projected: true });
    expect(mark('Rent spent so far', '£850')).toMatchObject({ computed: true });
    expect(mark('Going in each month', '£200')).toMatchObject({ computed: true });
    const a = toAnswer({ step: 'answer', why: '', tool: null, args: null, answer: 'Rent is projected to end the month at £850.', figures: [{ label: 'Projected rent at the end of the month', value: '£850.00', step: 1 }], confidence: 'high', caveats: [], cannotAnswer: false }, [plans]);
    expect(a).toMatchObject({ confidence: 'high', labels: [{ kind: 'projection' }] });
  });

  it('a payment due on a day to come is no projection: the app has it, so it is computed', () => {
    const due = `${new Date().getFullYear() + 1}-01-31`;
    const f = markFigures([{ label: `Tax due on 31 January ${due.slice(0, 4)}`, value: '£1,234.50', step: 1 }], [step('self_assessment', { payments: { januaryDue: 1234.5, januaryOn: due } })])[0]!;
    expect(f).toMatchObject({ computed: true });
  });

  it('that another step computes is computed, when the answer does not say which it is from', () => {
    const f = markFigures([{ label: 'Saved', value: '£500', step: null }], [step('projection', { today: { cash: 500 } }), step('plans', { goals: [{ saved: 500 }] }, { n: 2 })]);
    expect(f[0]).toMatchObject({ computed: true });
  });

  /** What a figure is marked: £250,000 is both today's and projected, and so is £850 of rent; £250,431.12 is only projected. */
  const marked = (label: string, value: string, results: unknown[], at: number | null = 1) => {
    const f = markFigures([{ label, value, step: at }], results.map((r, i) => step('investments', r, { n: i + 1 })))[0]!;
    return f.computed ? 'computed' : f.projected ? 'projected' : 'its own';
  };
  it.each([
    ['Growth today', '£75', { growth: 75 }],
    ['Investment value today', '£150', { value: 150, paidIn: 75, growth: 75 }],
    ['Total growth', '£75', { totals: { paidIn: 320, value: 395, growth: 75 } }],
    ['Investment gain', '£44', { accounts: [{ holdings: [{ cost: 120, value: 164, gain: 44 }] }] }],
    ['Growth', '£2k', { growth: 2000 }],
    ['Growth', '£2 million', { growth: 2_000_000 }],
    ['Growth lower than last year', '£75', { growth: 75 }],
    ['Growth, smaller', '£75', { growth: 75 }],
  ] as const)('keeps the ordinary match for %s %s', (label, value, result) => {
    expect(marked(label, value, [result])).toBe('computed');
  });

  it.each(['Investment return, negative', 'Investment return, less than paid in', 'Loss on investments', 'Investment loss this year', 'Lost', 'Below paid in'])('checks the sign of %s', (label) => {
    for (const [key, value] of [['growth', '£75'], ['growthPercent', '75%']] as const) {
      expect.soft(marked(label, value, [{ [key]: 75, value: 75, yearlyReturnPercent: 75 }])).toBe('its own');
      expect.soft(marked(label, value, [{ [key]: -75 }])).toBe('computed');
      expect.soft(marked(label, '+' + value, [{ [key]: -75 }])).toBe('its own');
    }
  });

  it.each(['Investment gain', 'Gained', 'Profit', 'Positive', 'More than paid in'])('checks the sign of %s', (label) => {
    expect(marked(label, '£75', [{ growth: 75 }])).toBe('computed');
    expect(marked(label, '£75', [{ growth: -75, value: 75 }])).toBe('its own');
    // A negative gain, written as one, is what it is.
    expect(marked(label, '-£75', [{ growth: -75 }])).toBe('computed');
  });

  const [rose, dropped] = [{ totals: { paidIn: 1_000, value: 1_075, growth: 75, growthPercent: 7.5 } }, { totals: { paidIn: 1_000, value: 925, growth: -75, growthPercent: -7.5 } }];
  const accounts = { accounts: [{ growth: 120 }, { growth: -45 }] };
  it.each([
    ['Gain/loss', '£75', rose],
    ['Gain/loss', '-£75', dropped],
    ['Unrealised gain/loss', '+£75', rose],
    ['Total gain/loss', '£75 (7.5%)', rose],
    ['Profit and loss', '£75', rose],
    ['Profit/loss', '£75', rose],
    ['Profit/loss', '-£75', dropped],
    ['Growth, down from last year', '£75', rose],
    ['Growth fell from last year', '£75', rose],
    ['Growth, up from last year', '-£75', dropped],
    ['Growth up to 5 April 2026', '-£75', dropped],
    ['Growth since the account was set up', '-£75', dropped],
    ['Growth since the top up', '-£75', dropped],
    ['ISA up, pension down', '+£120, -£45', accounts],
    ['Best and worst accounts', '+£120, -£45 lost', accounts],
    ['Loss this year, and growth last year', '-£45, £120', accounts],
  ] as const)('leaves the ordinary match to %s %s, which says no one direction', (label, value, result) => {
    expect(marked(label, value, [result])).toBe('computed');
  });

  it('does not take what else went down for a loss', () => {
    for (const label of ['Mortgage paid down', 'Set up', 'Top up']) expect(marked(label, '£75', [dropped]), label).toBe('its own');
  });

  it('checks the direction of a projected loss without changing its status', () => {
    expect(marked('Projected growth next year', '£75', [{ projected: { growth: 75 } }])).toBe('projected');
    expect(marked('Forecast investment loss', '£75', [{ projected: { growth: 75 } }])).toBe('its own');
    expect(marked('Forecast investment loss', '£75', [{ projected: { growth: -75 } }])).toBe('projected');
  });

  it.each([
    ['Paid in', '£75', { paidIn: 150, value: 75, growth: -75, pensions: 75, isas: 0 }],
    ['Value', '£150', { paidIn: 150, value: 210, growth: 60, pensions: 150, isas: 60 }],
    ['Investment value', '£150', { paidIn: 150, value: 210, growth: 60, pensions: 150, isas: 60 }],
  ] as const)('keeps %s to its field when one object gives both amounts', (label, value, totals) => {
    expect(marked(label, value, [{ totals }])).toBe('its own');
    const correct = label === 'Paid in' ? totals.paidIn : totals.value;
    expect(marked(label, '£' + correct, [{ totals }])).toBe('computed');
  });

  it.each([
    ['Value', '£1,075, up 7.5%', rose],
    ['Investment value', '£1,075 (up £75)', rose],
    ['Paid in', '£1,000 of £1,075', rose],
    ['Value', '£600 in pensions', { totals: { ...rose.totals, pensions: 600 } }],
  ] as const)('leaves the ordinary match to %s %s, which says more than the one amount', (label, value, result) => {
    expect(marked(label, value, [result])).toBe('computed');
  });

  it('keeps what a paired result projects', () => {
    const result = { ...rose, projected: { on: '2050-01-01', pensionPot: { median: 250_431 } } };
    for (const value of ['£250,431 at retirement', 'about £250k by 2050', '£250,431']) expect(marked('Value', value, [result]), value).toBe('projected');
  });

  it('applies the restriction to one result at a time and only when the fields occur together', () => {
    const investments = step('investments', { accounts: [{ paidIn: 120, value: 84 }], total: 84 });
    const tax = step('self_assessment', { boxes: [{ value: 84 }] }, { n: 2 });
    const figure = { label: 'Paid in', value: '£84', step: null };
    expect(markFigures([figure], [tax])[0]?.computed).toBe(true);
    expect(markFigures([figure], [investments, tax])[0]?.computed).toBe(true);
    expect(markFigures([{ ...figure, step: 1 }], [investments, tax])[0]?.computed).toBe(false);
    expect(marked('Paid in', '£84', [{ accounts: [{ paidIn: 120 }, { value: 84 }] }])).toBe('computed');
    expect(marked('Investment value today', '£84', [{ paidIn: 120, value: 84 }])).toBe('computed');
  });

  const both = { totals: { value: 250_000 }, projected: { on: '2050-01-01', pensionPot: { median: 250_000 } } };
  const monthName = new Date(`${today()}T12:00:00Z`).toLocaleString('en-GB', { month: 'long', timeZone: 'UTC' });
  const monthEnd = addDays(`${addMonths(today(), 1).slice(0, 7)}-01`, -1);

  it('however its words put a time to come', () => {
    for (const label of ['Pot at age 60', 'Pension pot when you’re 60', 'Pot at 60', 'Pot at State Pension age', 'Pot on retiring', 'Pot in a few years', 'Pot in several years', 'Pot in half a decade', 'Pot five years later', 'Pot heading for', 'Estimated pot', 'Likely pot', 'Future pot', 'Pot in the 2050s', 'Pot in 2050/51', 'Pot in the long run', 'Pot forecast', 'Forecast pot', 'Pot by 1/1/2050'])
      expect(marked(label, '£250,000', [both]), label).toBe('projected');
    const rent = { month: today().slice(0, 7), budgets: [{ name: 'Rent', budget: 900, spent: 850, left: 50, projected: { monthEnd: 850 } }] };
    for (const label of [`Rent by the end of ${monthName}`, `Rent by ${Number(monthEnd.slice(8))} ${monthName}`, `Rent by the end of ${monthName} ${monthEnd.slice(0, 4)}`, `Rent for the whole of ${monthName}`, 'Rent for the full month', 'Rent heading for']) expect(marked(label, '£850', [rent]), label).toBe('projected');
    // What was spent already, in as many words, is not.
    for (const label of ['Rent this month', 'Rent spent so far', `Rent paid in ${monthName} ${monthEnd.slice(0, 4)}`, 'Rent spent within a month', 'Most rent spent in a month']) expect(marked(label, '£850', [rent]), label).toBe('computed');
    for (const label of ['Pot', 'Pot today', 'Pot, up over 12 months', 'Estimated pot today']) expect(marked(label, '£250,000', [both]), label).toBe('computed');
  });

  it('rounded, is still the projected one, though today’s is exactly what it is rounded to', () => {
    const near = { totals: { value: 250_000 }, projected: { on: '2050-01-01', pensionPot: { median: 250_431.12 } } };
    for (const [label, value] of [['Pot in 2050', '£250k'], ['Pot in 2050', '£250,431'], ['Pot at age 60', 'about £250,000'], ['Projected pot', '£250k']] as const) expect(marked(label, value, [near]), `${label} ${value}`).toBe('projected');
    for (const [label, value] of [['Pot', '£250k'], ['Pot today', '£250,000']] as const) expect(marked(label, value, [near]), `${label} ${value}`).toBe('computed');
    // No more than it is rounded by, and never one written to the penny.
    expect(marked('Projected pot', '£251k', [near])).toBe('its own');
    expect(marked('Projected pot', '£250,431.00', [near])).toBe('its own');
  });

  it('is not said of a thing only called a project, or by a year', () => {
    const spent = { by: 'category', groups: [{ label: 'Garden project', spent: 1200 }] };
    for (const label of ['Garden project spending', 'Spent on DIY projects', 'Weather forecast app']) expect(marked(label, '£1,200', [spent]), label).toBe('computed');
    const saved = { goals: [{ name: 'House by 2050', saved: 1200, projected: { neededMorePerMonth: 1200 } }, { name: 'Loft project', saved: 1200 }], accounts: [{ name: 'Example Retirement 2050 Fund', value: 1200 }] };
    for (const label of ['Loft project: saved', 'Saved for the loft project', 'House by 2050: saved', 'Example Retirement 2050 Fund']) expect(marked(label, '£1,200', [saved]), label).toBe('computed');
    const a = toAnswer({ step: 'answer', why: '', tool: null, args: null, answer: 'You have spent £1,200 on the garden project.', figures: [{ label: 'Garden project spending', value: '£1,200', step: 1 }], confidence: 'high', caveats: [], cannotAnswer: false }, [step('spending_by', { by: 'category', groups: [{ label: 'Garden project', spent: 1200 }] })]);
    expect(a).toMatchObject({ confidence: 'high', caveats: [], figures: [{ computed: true }] });
  });

  it('a day with no year is the next there is, and a month is to come until it is over', () => {
    const now = '2026-07-15';
    for (const text of ['by 31 December', 'by the end of July', 'by the end of March', 'until 20 July', 'by 2026', 'by the end of 2026', 'the rest of July', 'by July 2026']) expect(speaksAhead(text, now), text).toBe(true);
    for (const text of ['the end of March', 'the whole of June', 'in July 2026', 'spent by 1 March', 'by the end of June 2026', 'in 2026', 'Garden project', 'It grew by £3,000 over 5 years', 'from 2019 to 2025']) expect(speaksAhead(text, now), text).toBe(false);
  });

  it('labels the answer with the assumptions it rests on, and is not taken for one the model made up', () => {
    const a = toAnswer({ step: 'answer', why: '', tool: null, args: null, answer: 'About that much.', figures: [{ label: 'Net worth', value: written(median()), step: 1 }], confidence: 'high', caveats: ['Its own caveat.'], cannotAnswer: false }, [projection()]);
    expect(a.confidence).toBe('high');
    expect(a.caveats.join()).not.toMatch(/worked out by the model itself/);
    const label = a.labels!.find((l) => l.kind === 'projection')!;
    expect(label.title).toBe('A projection, not a fact');
    expect(label.assumptions!.map((x) => x.label)).toEqual(expect.arrayContaining(['Inflation (CPI)']));
    expect(label.text).toMatch(/Inflation \(CPI\) [\d.]+% \(/);
    expect(a.caveats).toEqual([captionOf(label), 'Its own caveat.']);
  });

  it('labels an answer that quotes one from another tool, and not one that quotes none', () => {
    const goals = step('plans', result('plans', { section: 'goals' }));
    expect(labelsFor([goals], [], [])).toEqual([]);
    expect(labelsFor([goals], [], [{ projected: true }])).toMatchObject([{ kind: 'projection', text: expect.stringMatching(/Assumptions page/) as string }]);
    expect(labelsFor([step('balances', { on: today() })])).toEqual([]);
  });
});

describe('a projection in the answer’s words', () => {
  const inv = () => result<{ totals: { value: number }; projected: { on: string; pensionPot: { median: number } } }>('investments');
  const say = (answer: string, steps = [step('investments', inv())], earlier: AskStep[] = []) => toAnswer({ step: 'answer', why: '', tool: null, args: null, answer, figures: [], confidence: 'high', caveats: [], cannotAnswer: false }, steps, earlier).labels?.map((l) => l.kind);
  it('is labelled, to the pound or rounded, with no figure listed', () => {
    const pot = inv().projected.pensionPot.median;
    for (const text of [`The pot comes to £${pot.toLocaleString('en-GB')}.`, `That is about £${(pot / 1e6).toFixed(2)} million.`, `Roughly £${Math.round(pot / 1000)}k.`, 'You could retire on a good deal more.', `Your pensions would be worth far more by ${inv().projected.on.slice(0, 4)}.`]) expect(say(text), text).toEqual(['projection']);
    // A follow-up that quotes what an earlier question found is, too.
    expect(say(`As before, £${pot.toLocaleString('en-GB')}.`, [], [step('investments', inv())])).toEqual(['projection']);
  });
  it('and an answer that uses none of it is not', () => {
    expect(say(`Your investments are worth £${inv().totals.value.toLocaleString('en-GB', { minimumFractionDigits: 2 })} today.`)).toBeUndefined();
    expect(say('Your pension pot would be larger.', [step('balances', { accounts: [] })])).toBeUndefined();
    // A pension as it is today is no projection; beside what it could come to, it is.
    const pot = { totals: { value: 81_000 }, projected: { on: '2050-01-01', pensionPot: { median: 250_431.12 } } };
    expect(say('Your pension pot is worth £81,000 today.', [step('investments', pot)])).toBeUndefined();
    expect(say('It grew by £3,000 over 5 years.', [step('investments', pot)])).toBeUndefined();
    for (const text of ['Your pension pot is worth £81,000 today. At age 60 it is roughly three times as much.', 'Your pension pot is worth £81,000 today, and about £250k at 60.', 'Your pension pot comes to a good deal.']) expect(say(text, [step('investments', pot)]), text).toEqual(['projection']);
  });
});

describe('through Ask itself', () => {
  /** Asks questions one after another in a conversation, of a model that follows a script and never mentions a disclaimer. */
  async function ask(questions: string[], answer: (req: UnifiedModelRequest, call: number) => unknown) {
    const provider = scripted(scriptedMeta(), answer);
    await useModel(demo, 'ask', provider, { model: 'script' });
    const workDir = path.join(demo.dir, `work-${Math.random().toString(36).slice(2)}`);
    const sessions = new SessionLog(workDir);
    await sessions.init({ sweep: false });
    const service = new AskService(demo.store, demo.analytics, { ...demo.config, workDir }, sessions, undefined, only(provider));
    await service.init({ sweep: false });
    try {
      let id = '';
      for (const question of questions) {
        id = (id ? await service.ask(id, { question }) : await service.start({ question })).id;
        while (['queued', 'running'].includes(service.get(id)!.turns.at(-1)!.status)) await new Promise((r) => setTimeout(r, 5));
      }
      const turns = service.get(id)!.turns;
      expect(turns.map((t) => t.error)).toEqual(turns.map(() => undefined));
      return { turns, seen: provider.seen };
    } finally {
      service.stop();
      sessions.stop();
    }
  }

  it('the Self Assessment disclaimer is on every answer from the call on, whatever the model says or leaves out', async () => {
    const plain = askAnswer('You are due some tax back.', []);
    const { turns, seen } = await ask(['Do I owe tax for last year?', 'And is that everything?', 'What is in my current account?'], (_req, call) => [askCall('balances', {}), askCall('self_assessment', {}), plain, askCall('coverage', {}), plain, askCall('balances', {}), plain][call - 1]);
    for (const t of turns) {
      expect(t.answer!.labels, t.question).toMatchObject([{ kind: 'self-assessment', title: CHECK_EVERYTHING_TITLE, text: SA_DISCLAIMER }]);
      expect(t.answer!.caveats[0]).toBe(`${CHECK_EVERYTHING_TITLE}. ${SA_DISCLAIMER}`);
    }
    // The model is not given back what the app added, to repeat or to argue with.
    expect(JSON.stringify(seen.at(-1)!.history)).not.toContain('You are responsible for your return');
  });

  it('an answer is kept whole when something else is saved while it is: a restart finds both', async () => {
    const provider = scripted(scriptedMeta(), (_req, call) => (call % 2 ? askCall('balances', {}) : askAnswer('Fine.', [])));
    await useModel(demo, 'ask', provider, { model: 'script' });
    const workDir = path.join(demo.dir, 'work-race');
    const sessions = new SessionLog(workDir);
    await sessions.init({ sweep: false });
    const open = async () => {
      const s = new AskService(demo.store, demo.analytics, { ...demo.config, workDir }, sessions, undefined, only(provider));
      await s.init({ sweep: false });
      return s;
    };
    const service = await open();
    const done = async (id: string) => {
      while (['queued', 'running'].includes(service.get(id)!.turns.at(-1)!.status)) await new Promise((r) => setTimeout(r, 2));
    };
    const { id } = await service.start({ question: 'What is in my accounts?' });
    await done(id);
    // As the second answer is being written down, the first is marked wrong.
    const inner = service as unknown as { save(c: { turns: { answer?: unknown }[] }): Promise<void> };
    const save = inner.save.bind(service);
    const others: Promise<unknown>[] = [];
    let asked = false;
    inner.save = (c) => {
      const saving = save(c);
      if (asked || !c.turns[1]?.answer) return saving;
      asked = true;
      others.push(service.feedback(id, service.get(id)!.turns[0]!.id, { wrong: true, note: 'An example note' }));
      return saving;
    };
    await service.ask(id, { question: 'And what else is there?' });
    await done(id);
    await Promise.all(others);
    expect(others).toHaveLength(1);
    const again = await open();
    expect(again.get(id)!.turns.map((t) => [t.status, t.error, Boolean(t.answer), t.feedback?.note])).toEqual([['answered', undefined, true, 'An example note'], ['answered', undefined, true, undefined]]);
    for (const s of [service, again]) s.stop();
    sessions.stop();
  });

  it('a question taken back is said to be over only once that is on disk, and is never begun', async () => {
    let asked = 0;
    const provider = scripted(scriptedMeta(), async () => {
      asked++;
      await new Promise((r) => setTimeout(r, 30));
      return askAnswer('Fine.', []);
    });
    await useModel(demo, 'ask', provider, { model: 'script' });
    const workDir = path.join(demo.dir, 'work-taken-back');
    const sessions = new SessionLog(workDir);
    await sessions.init({ sweep: false });
    const service = new AskService(demo.store, demo.analytics, { ...demo.config, workDir }, sessions, undefined, only(provider));
    await service.init({ sweep: false });
    try {
      const { id } = await service.start({ question: 'What is in my accounts?' });
      const turn = (await service.ask(id, { question: 'And what else is there?' })).turns[1]!;
      const onDisk = () => (JSON.parse(readFileSync(path.join(workDir, 'ask', `${id}.json`), 'utf8')) as { turns: { status: string; finishedAt?: string }[] }).turns[1]!;
      const back = service.cancel(id, turn.id);
      expect([turn.status, onDisk().status]).toEqual(['queued', 'queued']);
      // Twice is refused, not counted twice.
      await expect(service.cancel(id, turn.id)).rejects.toMatchObject({ status: 409 });
      await back;
      expect([turn.status, onDisk().status, onDisk().finishedAt]).toEqual(['cancelled', 'cancelled', turn.finishedAt]);
      // One taken back while it is still being saved for the first time.
      const third = service.ask(id, { question: 'And one more thing?' });
      while (service.get(id)!.turns.length < 3) await new Promise((r) => setImmediate(r));
      await service.cancel(id, service.get(id)!.turns[2]!.id);
      await third;
      while (service.get(id)!.turns.some((t) => ['queued', 'running'].includes(t.status))) await new Promise((r) => setTimeout(r, 5));
      expect(service.get(id)!.turns.map((t) => t.status)).toEqual(['answered', 'cancelled', 'cancelled']);
      expect(asked).toBe(1);
    } finally {
      service.stop();
      sessions.stop();
    }
  });

  it('is there when the call failed, or the model says it cannot answer', async () => {
    const { turns } = await ask(['What is my tax return like?'], (_req, call) => (call === 1 ? askCall('self_assessment', { taxYear: 'soon' }) : askAnswer('I cannot say.', [], { cannotAnswer: true })));
    expect(turns[0]!.steps[0]!.error).toMatch(/must be a tax year/);
    expect(turns[0]!.answer!.labels).toMatchObject([{ kind: 'self-assessment' }]);
  });

  it('a projection says it is one, and an ordinary question carries no label at all', async () => {
    const { turns } = await ask(['What will I be worth in ten years?'], (_req, call) => (call === 1 ? askCall('projection', { on: addMonths(today(), 120) }) : askAnswer('A good deal more.', [])));
    expect(turns[0]!.answer!.labels).toMatchObject([{ kind: 'projection' }]);
    expect(turns[0]!.answer!.labels![0]!.assumptions!.length).toBeGreaterThan(2);
    const usual = await ask(['What is in my accounts?'], (_req, call) => (call === 1 ? askCall('balances', {}) : askAnswer('Some money.', [])));
    expect(usual.turns[0]!.answer!.labels).toBeUndefined();
    expect(usual.turns[0]!.answer!.caveats).toEqual([]);
  });
});
