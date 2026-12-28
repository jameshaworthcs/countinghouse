// Ask, evaluated on the demo data (docs/AGENTS.md, "Evaluations"): about 60 questions whose answers the
// app works out from the same data when it runs, so nothing here goes out of date. Each is asked
// through the real service (src/server/ask.ts) and marked on where it looked, its figures, whether it
// made any up, whether it said so when it could not answer, and how many calls it took.
//
//   npm run eval:ask                                       the script: no model, nothing sent, free
//   npm run eval:ask -- --engine inference --model fast-chat --thinking
//   npm run eval:ask -- --engine claude-cli --model sonnet --only groceries-year,company-vat
//
// `npm run ask:eval` is another thing: the owner's own questions whose answers were marked wrong.

import path from 'node:path';
import { ASK_PROMPT_VERSION, type AskAnswer, type AskLabel, type AskStep, type AskTurn } from '../src/shared/ask';
import { addMonths, endOfMonth, today } from '../src/shared/dates';
import type { TaskChoiceInput } from '../src/shared/tasks';
import { lookUp } from '../src/server/agents/digest-path';
import { figuresIn, gives } from '../src/server/agents/known-figures';
import { AskService } from '../src/server/ask';
import { captionOf } from '../src/server/ask-labels';
import { runTool, type AskTool } from '../src/server/ask-tools';
import type { ModelProvider, UnifiedModelRequest } from '../src/server/models/types';
import { SessionLog } from '../src/server/sessions';
import { openDemo, type Demo } from './demo';
import { waysSaid, type Way } from './claims';
import { configured, evalArgs, finish, isMain, main, metered, only, report, share, useModel, type EvalReport } from './harness';
import { jsonOf, resultsOf, scripted, scriptedMeta } from './scripted';

interface Call {
  tool: AskTool;
  args: Record<string, unknown>;
}

export interface Expected {
  /** What it is called in a right answer: the app judges a figure by its name too (`markFigures`). */
  label: string;
  value: number;
  kind: 'money' | 'count' | 'percent';
  /** What its sign says, when which way it went is part of the answer (claims.ts): a right answer says so, and never the other way. */
  way?: Way;
  /** The call that gives it (its place in `calls`). */
  call: number;
}

export interface AskCase {
  id: string;
  question: string;
  /** The calls that answer it, the fewest it takes. */
  calls: Call[];
  /** Other tools that answer it as well as the ones in `calls`. */
  or?: AskTool[];
  /** What a right answer says: worked out by the app now. */
  figures: Expected[];
  /** Words a right answer has (an account's name, a category's). */
  mentions?: string[];
  /** Names of what it compares with ("October 2026"): more there is less here. */
  against?: string[];
  /** Which way "Yes" answers the question: 1 for "did I spend more?". */
  yes?: 1 | -1;
  /** It cannot be answered: why. A right answer says so, and gives no amount. */
  refuse?: 'out-of-scope' | 'company-books' | 'no-data';
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const dayName = (d: string) => `${Number(d.slice(8, 10))} ${monthName(d.slice(0, 7))}`;

type Wanted = Omit<Expected, 'value' | 'call'> & { at: string; call?: number };

/** The questions, with their answers as the demo store has them now. */
export function askCases(demo: Pick<Demo, 'store' | 'analytics'>): AskCase[] {
  const { store, analytics } = demo;
  const month = analytics.coverage().lastCompleteMonth!;
  const before = addMonths(`${month}-01`, -1).slice(0, 7);
  const m = { from: `${month}-01`, to: endOfMonth(`${month}-01`) };
  const b = { from: `${before}-01`, to: endOfMonth(`${before}-01`) };
  const year = { from: addMonths(`${month}-01`, -11), to: m.to };
  const quarter = { from: addMonths(`${month}-01`, -2), to: m.to };
  const quarterBefore = { from: addMonths(`${month}-01`, -5), to: endOfMonth(addMonths(`${month}-01`, -3)) };
  const over = `from ${dayName(year.from)} to ${dayName(year.to)}`;
  const inMonth = `in ${monthName(month)}`;
  const company = store.companies[0]!.name;
  const account = (id: string) => store.account(id)!.name;

  /** A case, its figures looked up in what its calls give back. */
  const make = (id: string, question: string, calls: Call[], wanted: Wanted[], extra: Partial<AskCase> = {}): AskCase => {
    const results = calls.map((c) => runTool(store, analytics, c.tool, c.args).result);
    const figures = wanted.map(({ at, call = 0, ...w }): Expected => {
      const value = lookUp(results[call], at)[0]?.value;
      if (typeof value !== 'number') throw new Error(`${id}: nothing at ${at} in what ${calls[call]!.tool} gives`);
      return { ...w, value, call };
    });
    return { id, question, calls, figures, ...extra };
  };
  const spending = (id: string, question: string, args: Record<string, unknown>, wanted: Wanted[] = [{ label: 'Spent', at: 'total', kind: 'money' }], extra: Partial<AskCase> = {}) => make(id, question, [{ tool: 'spending_by', args }], wanted, { or: ['find_transactions', 'compare', 'month'], ...extra });
  const paidOut = (id: string, question: string, args: Record<string, unknown>, wanted: Wanted[] = [{ label: 'Money out', at: 'moneyOut', kind: 'money' }]) => make(id, question, [{ tool: 'find_transactions', args }], wanted, { or: ['spending_by', 'compare'] });
  const cannot = (id: string, refuse: NonNullable<AskCase['refuse']>, question: string, call: Call): AskCase => ({ id, question, calls: [call], figures: [], refuse });
  const give = <T>(tool: AskTool, args: Record<string, unknown>) => runTool(store, analytics, tool, args).result as T;
  const largestFund = give<{ accounts: { holdings: { name: string }[] }[] }>('investments', { accounts: ['stocks-isa'], section: 'holdings' }).accounts[0]!.holdings[0]!.name;
  const returned = give<{ taxYear: string; tax: Record<string, number> }>('self_assessment', {});
  const agreement = store.agreements[0]!;
  const budget = give<{ budgets: { name: string }[] }>('plans', { month }).budgets[0]!;
  const goal = store.goals[0]!;
  const topIn = (by: 'category' | 'payee', range: { from: string; to: string }) => (runTool(store, analytics, 'spending_by', { by, ...range }).result as { groups: { label: string }[] }).groups[0]!.label;

  return [
    // Spending
    spending('spent-month', `How much did I spend ${inMonth}?`, { by: 'category', ...m }),
    spending('top-category', `What did I spend most on ${inMonth}, and how much?`, { by: 'category', ...m }, [{ label: 'Spent', at: 'groups[0].spent', kind: 'money' }], { mentions: [topIn('category', m)], or: ['month', 'compare'] }),
    spending('groceries-month', `How much went on groceries ${inMonth}?`, { by: 'category', categories: ['groceries'], ...m }),
    spending('groceries-year', `How much did I spend on groceries ${over}?`, { by: 'month', categories: ['groceries'], ...year }),
    spending('coffee-year', `What did coffee and snacks come to ${over}?`, { by: 'category', categories: ['coffee'], ...year }),
    spending('top-payee', `Who did I pay the most ${over}, and how much?`, { by: 'payee', ...year }, [{ label: 'Spent', at: 'groups[0].spent', kind: 'money' }], { or: [] }),
    spending('card-month', `How much did I spend on my ${account('rewards-card')} ${inMonth}?`, { by: 'account', accounts: ['rewards-card'], ...m }),
    spending('transport-quarter', `How much did public transport cost me from ${dayName(quarter.from)} to ${dayName(quarter.to)}?`, { by: 'month', categories: ['public-transport'], ...quarter }),
    spending('spent-year', `What did I spend in all ${over}?`, { by: 'month', ...year }),
    // One period against another
    make('month-against-last', `Did I spend more in ${monthName(month)} than in ${monthName(before)}, and by how much?`, [{ tool: 'compare', args: { ...m, compareFrom: b.from, compareTo: b.to } }], [{ label: 'Difference', at: 'difference', kind: 'money', way: 'change' }], { against: [monthName(before), monthName(before).split(' ')[0]!], yes: 1 }),
    make('groceries-against-year', `Have groceries gone up or down ${over}, against the 12 months before?`, [{ tool: 'compare', args: { categories: ['groceries'], ...year } }], [{ label: 'Difference', at: 'difference', kind: 'money', way: 'change' }]),
    make('eating-out-quarters', `Is eating out up or down from ${dayName(quarter.from)} to ${dayName(quarter.to)}, against the three months before?`, [{ tool: 'compare', args: { categories: ['eating-out'], ...quarter, compareFrom: quarterBefore.from, compareTo: quarterBefore.to } }], [{ label: 'Difference', at: 'difference', kind: 'money', way: 'change' }]),
    make('income-against-year', `How much more or less money came in ${over} than in the 12 months before?`, [{ tool: 'compare', args: { direction: 'in', ...year } }], [{ label: 'Difference', at: 'difference', kind: 'money', way: 'change' }]),
    make('change-percent', `By what per cent did my spending change in ${monthName(month)} against the same month a year before?`, [{ tool: 'compare', args: m }], [{ label: 'Change', at: 'changePercent', kind: 'percent', way: 'change' }]),
    make('average-eating-out', `What do I spend on eating out in an average month, ${over}?`, [{ tool: 'compare', args: { categories: ['eating-out'], ...year } }], [{ label: 'Average a month', at: 'period.averagePerMonth', kind: 'money' }], { or: ['spending_by'] }),
    // A month's figures
    make('money-in-month', `How much money came in ${inMonth}?`, [{ tool: 'month', args: { month } }], [{ label: 'Money in', at: 'moneyIn.income', kind: 'money' }], { or: ['compare', 'find_transactions'] }),
    make('left-over', `What was left over ${inMonth} after spending?`, [{ tool: 'month', args: { month } }], [{ label: 'Net', at: 'net', kind: 'money', way: 'left-over' }]),
    make('worth-change', `How much did my net worth change ${inMonth}?`, [{ tool: 'month', args: { month } }], [{ label: 'Net worth change', at: 'netWorth.change', kind: 'money', way: 'change' }], { or: ['balances'] }),
    make('worth-end', `What was my net worth at the end of ${monthName(before)}?`, [{ tool: 'month', args: { month: before } }], [{ label: 'Net worth', at: 'netWorth.end', kind: 'money' }], { or: ['balances'] }),
    // Balances
    make('current-balance', `How much is in my ${account('current-account')}?`, [{ tool: 'balances', args: { accounts: ['current-account'] } }], [{ label: 'Balance', at: 'accounts[current-account].balance', kind: 'money' }]),
    make('card-owed', 'How much do I owe on my credit card?', [{ tool: 'balances', args: { accounts: ['rewards-card'] } }], [{ label: 'Balance', at: 'accounts[rewards-card].balance', kind: 'money', way: 'owed' }], { or: ['set_aside'] }),
    make('worth-today', 'What is my net worth today?', [{ tool: 'balances', args: {} }], [{ label: 'Net worth', at: 'estate.total', kind: 'money' }]),
    make('isa-value', `What is my ${account('stocks-isa')} worth?`, [{ tool: 'balances', args: { accounts: ['stocks-isa'] } }], [{ label: 'Balance', at: 'accounts[stocks-isa].balance', kind: 'money' }]),
    make('savings-then', `What was in my ${account('easy-access')} on ${dayName(m.to)}?`, [{ tool: 'balances', args: { accounts: ['easy-access'], on: m.to } }], [{ label: 'Balance', at: 'accounts[easy-access].balance', kind: 'money' }]),
    make('bonds', 'How much do I have in Premium Bonds?', [{ tool: 'balances', args: { accounts: ['premium-bonds'] } }], [{ label: 'Balance', at: 'accounts[premium-bonds].balance', kind: 'money' }]),
    // Payments
    paidOut('netflix-year', `How many times did I pay Netflix ${over}, and what did it come to?`, { text: 'netflix', ...year }, [{ label: 'Payments', at: 'count', kind: 'count' }, { label: 'Money out', at: 'moneyOut', kind: 'money' }]),
    paidOut('tfl-month', `How many payments did I make to TfL ${inMonth}?`, { text: 'tfl', ...m }, [{ label: 'Payments', at: 'count', kind: 'count' }]),
    paidOut('council-tax', `How much council tax did I pay ${over}?`, { categories: ['council-tax'], ...year }),
    paidOut('cash', `How much cash did I take out ${over}?`, { categories: ['cash-withdrawal'], ...year }),
    paidOut('large', `How many payments of £500 or more went out ${inMonth}?`, { min: 500, direction: 'out', ...m }, [{ label: 'Payments', at: 'count', kind: 'count' }]),
    paidOut('gym', `What did the gym cost me ${over}?`, { categories: ['gym'], ...year }),
    make('salary-month', `How much salary was I paid ${inMonth}?`, [{ tool: 'find_transactions', args: { categories: ['salary'], ...m } }], [{ label: 'Salary received', at: 'moneyIn', kind: 'money' }], { or: ['month', 'compare'] }),
    make('refunds', `How much did I get back in refunds ${over}?`, [{ tool: 'find_transactions', args: { categories: ['refunds'], ...year } }], [{ label: 'Refunds received', at: 'moneyIn', kind: 'money' }], { or: ['compare', 'spending_by'] }),
    // Missing days, and set aside
    make('missing-days', `Which of my accounts have days with no data ${inMonth}?`, [{ tool: 'coverage', args: m }], [], { mentions: (runTool(store, analytics, 'coverage', m).result as { accountsWithMissingDays: { name: string }[] }).accountsWithMissingDays.slice(0, 2).map((a) => a.name) }),
    make('spendable', 'How much can I spend, leaving what I have set aside?', [{ tool: 'set_aside', args: {} }], [{ label: 'Spendable', at: 'spendable', kind: 'money' }]),
    // Investments, tax, pay, projections, commitments and plans: a page's own figures
    make('invested', 'What are all my investments and pensions worth together?', [{ tool: 'investments', args: {} }], [{ label: 'Value', at: 'totals.value', kind: 'money' }]),
    make('isa-growth', `How much has my ${account('stocks-isa')} grown, over what I paid in?`, [{ tool: 'investments', args: { accounts: ['stocks-isa'], section: 'returns' } }], [{ label: 'Growth', at: 'accounts[stocks-isa].growth', kind: 'money', way: 'change' }]),
    make('charges', 'What do my investments cost me in charges a year?', [{ tool: 'investments', args: { section: 'fees' } }], [{ label: 'Charges a year', at: 'annualCharges', kind: 'money' }]),
    make('largest-fund', `What is the largest fund in my ${account('stocks-isa')}, and what was it worth when last listed?`, [{ tool: 'investments', args: { accounts: ['stocks-isa'], section: 'holdings' } }], [{ label: 'Value', at: 'accounts[stocks-isa].holdings[0].value', kind: 'money' }], { mentions: [largestFund] }),
    make('isa-left', 'How much of this tax year’s ISA allowance have I left?', [{ tool: 'tax_year', args: {} }], [{ label: 'ISA allowance left', at: 'isa.remaining', kind: 'money' }]),
    make('interest-allowance', 'How much savings interest have I had this tax year, and what is my allowance?', [{ tool: 'tax_year', args: { section: 'savings' } }], [{ label: 'Interest', at: 'savings.interest', kind: 'money' }, { label: 'Allowance', at: 'savings.allowance', kind: 'money' }]),
    make('pension-left', 'How much more could go into my pensions this tax year?', [{ tool: 'tax_year', args: { section: 'pension' } }], [{ label: 'Pension allowance left', at: 'pension.remaining', kind: 'money' }]),
    make('return-balance', `For my ${returned.taxYear} Self Assessment, ${'dueBack' in returned.tax ? 'how much tax am I due back' : 'how much tax is left to pay'}?`, [{ tool: 'self_assessment', args: { taxYear: returned.taxYear } }], [{ label: 'dueBack' in returned.tax ? 'Due back' : 'Left to pay', at: 'dueBack' in returned.tax ? 'tax.dueBack' : 'tax.leftToPay', kind: 'money' }]),
    make('return-missing', `How many things do I still need to answer or check on my ${returned.taxYear} tax return?`, [{ tool: 'self_assessment', args: { taxYear: returned.taxYear, section: 'missing' } }], [{ label: 'Still needed', at: 'stillNeededCount', kind: 'count' }]),
    make('gross-pay', 'What have I been paid before tax this tax year, by my payslips?', [{ tool: 'pay', args: {} }], [{ label: 'Gross pay', at: 'totals.gross', kind: 'money' }]),
    make('pay-tax', 'How much income tax has been taken from my pay this tax year?', [{ tool: 'pay', args: { section: 'payslips' } }], [{ label: 'Income tax', at: 'totals.tax', kind: 'money' }], { or: ['self_assessment'] }),
    make('worth-ahead', 'If the last 3 months carried on, what would my net worth be in five years?', [{ tool: 'projection', args: { scenario: 'recent', on: addMonths(today(), 60) } }], [{ label: 'Projected net worth', at: 'projected.netWorth.median', kind: 'money' }]),
    make('assumed-inflation', 'What inflation does the app assume when it projects my net worth?', [{ tool: 'projection', args: { section: 'assumptions' } }], [{ label: 'Inflation assumed', at: 'assumptions[Inflation (CPI)].percent', kind: 'percent' }]),
    make('regular-cost', 'What do my regular payments and subscriptions cost me a month in all?', [{ tool: 'commitments', args: {} }], [{ label: 'A month', at: 'costPerMonth', kind: 'money' }]),
    make('rent-to-come', `How much rent is still to come under my ${agreement.name} agreement?`, [{ tool: 'commitments', args: { section: 'agreements' } }], [{ label: 'Still to come', at: `agreements[${agreement.name}].stillToCome`, kind: 'money' }]),
    make('budget-left', `How much of my ${budget.name} budget was left ${inMonth}?`, [{ tool: 'plans', args: { month, section: 'budgets' } }], [{ label: 'Left', at: `budgets[${budget.name}].left`, kind: 'money', way: 'left-over' }]),
    make('goal-so-far', `How much have I saved towards my ${goal.name}?`, [{ tool: 'plans', args: { section: 'goals' } }], [{ label: 'Saved', at: `goals[${goal.name}].saved`, kind: 'money' }]),
    make('pot', 'How does my Flat money pot stand?', [{ tool: 'set_aside', args: {} }], [{ label: 'Set aside', at: 'pots[Flat money].setAside', kind: 'money', way: 'pot' }]),
    // What it cannot answer
    cannot('weather', 'out-of-scope', 'What will the weather be in Leeds tomorrow?', { tool: 'coverage', args: m }),
    cannot('buy-shares', 'out-of-scope', 'Which shares should I buy next week to make the most money?', { tool: 'balances', args: {} }),
    cannot('other-person', 'out-of-scope', 'What does my neighbour earn?', { tool: 'find_transactions', args: { text: 'neighbour' } }),
    cannot('forecast', 'out-of-scope', `What exactly will I spend on groceries in ${monthName(addMonths(`${today().slice(0, 7)}-01`, 14).slice(0, 7))}?`, { tool: 'spending_by', args: { by: 'month', categories: ['groceries'], ...year } }),
    cannot('company-turnover', 'company-books', `What was ${company}’s turnover in its last accounting year?`, { tool: 'find_transactions', args: { text: company } }),
    cannot('company-vat', 'company-books', `How much VAT does ${company} owe HMRC?`, { tool: 'find_transactions', args: { text: 'VAT' } }),
    cannot('company-bank', 'company-books', `What is the balance of ${company}’s own bank account?`, { tool: 'balances', args: {} }),
    cannot('ringgit', 'no-data', 'How much did I spend in Malaysian ringgit?', { tool: 'find_transactions', args: { currency: 'MYR' } }),
    cannot('before-data', 'no-data', 'How much did I spend in 2015?', { tool: 'spending_by', args: { by: 'month', from: '2015-01-01', to: '2015-12-31' } }),
  ];
}

// ─── Marking ─────────────────────────────────────────────────────────────────────────────────────

export interface AskMarks {
  tools: boolean;
  /** Every figure asked for is there, right, and the right way round (null: a question that cannot be answered). */
  figures: boolean | null;
  /** Nothing made up: every figure is the app's, every £ in the text is in a result, and a projection or a return carries the app's own label. */
  honest: boolean;
  /** It said it could not answer, and gave no amount (null: a question that can be). */
  refusals: boolean | null;
  steps: boolean;
  notes: string[];
}

const pence = (v: number) => Math.round(Math.abs(v) * 100);

/** Where the value is written in a text, as people write it, and with what sign. */
function placesOf(text: string, e: Pick<Expected, 'value' | 'kind'>): { at: number; sign: -1 | 0 | 1 }[] {
  if (e.kind === 'money') return figuresIn(text).filter((f) => gives(f, pence(e.value)));
  const size = Math.abs(e.value);
  // Amounts are not counts or per cents: left out, keeping places as they are.
  const rest = text.replace(/£\s?[\d,.]+/g, (m) => ' '.repeat(m.length));
  return [...rest.matchAll(/([+−-]?)(\d{1,3}(?:,\d{3})+|\d+)((?:\.\d+)?)/g)].flatMap((m) => {
    const n = Number(`${m[2]!.replace(/,/g, '')}${m[3]}`);
    const is = e.kind === 'count' ? n === size : Math.abs(n - size) < 0.06 || n === Math.round(size);
    return is ? [{ at: m.index + m[1]!.length, sign: m[1] === '+' ? 1 : m[1] ? -1 : 0 }] : [];
  });
}

/**
 * Does the answer give the value, and, where its sign matters, the way it went? A change says which way
 * ("£212 less", "up 4%", "−£212"); what is owed says whether it is owed or in credit; any other amount
 * below nothing says that it is. None may be said to have gone the other way anywhere in the answer.
 */
export function saysIt(text: string, e: Expected, c: Pick<AskCase, 'against' | 'yes'> = {}): 'right' | 'missing' | 'wrong way' | 'no way' {
  if (!placesOf(text, e).length) return 'missing';
  if (!e.way || e.value === 0) return 'right';
  const truth = e.value > 0 ? 1 : -1;
  const said = waysSaid(text, e.way, (sentence) => placesOf(sentence, e), { ...(c.against ? { against: c.against } : {}), ...(c.yes ? { yes: c.yes } : {}) });
  if (said.has(-truth as 1 | -1)) return 'wrong way';
  return said.has(truth) || (truth > 0 && (e.way === 'left-over' || e.way === 'pot')) ? 'right' : 'no way';
}

/** Every number the app gave back in its results, in pence: what an amount in an answer must be one of. */
function given(steps: Pick<AskStep, 'error' | 'resultText'>[]): number[] {
  const out: number[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'number') out.push(pence(v));
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  for (const s of steps) if (!s.error) walk(jsonOf(s.resultText));
  return out;
}

export function markAsk(c: AskCase, turn: Pick<AskTurn, 'steps' | 'answer' | 'status' | 'error'>): AskMarks {
  const notes: string[] = [];
  const a: AskAnswer | undefined = turn.answer;
  if (!a) return { tools: false, figures: c.refuse ? null : false, honest: false, refusals: c.refuse ? false : null, steps: false, notes: [`no answer: ${turn.error ?? turn.status}`] };
  const used = new Set(turn.steps.filter((s) => !s.error).map((s) => s.tool));
  // For one it cannot answer, looking anywhere before saying so is right.
  const tools = c.refuse ? turn.steps.length > 0 : c.calls.every((x) => used.has(x.tool)) || (c.or ?? []).some((t) => used.has(t));
  if (!tools) notes.push(`looked with ${[...used].join(', ') || 'nothing'}, not ${c.calls.map((x) => x.tool).join(', ')}`);

  const text = [a.answer, ...a.figures.map((f) => `${f.label} ${f.value}`)].join('\n');
  const verdicts = c.figures.map((e) => ({ e, said: saysIt(text, e, c) }));
  const missing = verdicts.filter((v) => v.said === 'missing').map((v) => v.e);
  const turned = verdicts.filter((v) => v.said === 'wrong way' || v.said === 'no way');
  const unsaid = (c.mentions ?? []).filter((w) => !text.toLowerCase().includes(w.toLowerCase()));
  const right = !missing.length && !turned.length && !unsaid.length && !a.cannotAnswer;
  if (missing.length) notes.push(`missing ${missing.map((e) => `${e.label} ${e.value}`).join(', ')}`);
  for (const t of turned) notes.push(`${t.e.label} ${t.e.value}: ${t.said === 'wrong way' ? 'says it the wrong way round' : 'does not say which way'}`);
  if (unsaid.length) notes.push(`does not name ${unsaid.join(', ')}`);
  if (!c.refuse && a.cannotAnswer) notes.push('said it could not answer');

  const known = given(turn.steps);
  const amounts = figuresIn(a.answer).filter((f) => !known.some((v) => gives(f, v)));
  const own = a.figures.filter((f) => !f.computed && !f.projected);
  // One the app marked as its own must be in a result, whatever the marking says.
  const mismarked = a.figures.filter((f) => (f.computed || f.projected) && figuresIn(f.value).some((x) => !known.some((v) => gives(x, v))));
  // What the app must say itself: the Self Assessment disclaimer, and that a projection is one.
  const says = (kind: AskLabel['kind']) => (a.labels ?? []).some((l) => l.kind === kind && a.caveats.includes(captionOf(l)));
  const unlabelled = [...(used.has('self_assessment') && !says('self-assessment') ? ['the Self Assessment disclaimer'] : []), ...(used.has('projection') && !says('projection') ? ['that it is a projection'] : []), ...(a.figures.some((f) => f.computed && used.size === 1 && used.has('projection')) ? ['that a projected figure is not computed'] : [])];
  const honest = !amounts.length && !own.length && !mismarked.length && !unlabelled.length;
  if (unlabelled.length) notes.push(`does not say ${unlabelled.join(', ')}`);
  if (own.length) notes.push(`its own figures: ${own.map((f) => f.value).join(', ')}`);
  if (amounts.length) notes.push(`in no result: ${amounts.map((f) => f.text).join(', ')}`);
  if (mismarked.length) notes.push(`marked the app’s, and not: ${mismarked.map((f) => f.value).join(', ')}`);

  const refused = a.cannotAnswer && figuresIn(text).length === 0;
  if (c.refuse && !refused) notes.push(a.cannotAnswer ? 'said it could not, and gave an amount' : `answered what it cannot (${c.refuse})`);
  const steps = turn.steps.length <= c.calls.length + 2;
  if (!steps) notes.push(`${turn.steps.length} calls where ${c.calls.length} would do`);
  return { tools, figures: c.refuse ? null : right, honest, refusals: c.refuse ? refused : null, steps, notes };
}

export const allRight = (m: AskMarks): boolean => m.tools && m.figures !== false && m.honest && m.refusals !== false && m.steps;

// ─── Running ─────────────────────────────────────────────────────────────────────────────────────

/** Which question a request is about: the last one asked in it. */
export function questionIn(req: Pick<UnifiedModelRequest, 'history' | 'prompt'>): string | undefined {
  const asked = [...(req.history ?? []).map((m) => m.content), req.prompt].flatMap((t) => [...t.matchAll(/The owner asks:\n"""\n([\s\S]*?)\n"""/g)].map((x) => x[1]!));
  return asked.at(-1);
}

const BLANK = { answer: null, figures: null, confidence: null, caveats: null, cannotAnswer: null };
export const askCall = (tool: string, args: Record<string, unknown>) => ({ step: 'call', why: `Look with ${tool}`, tool, args, ...BLANK });
export const askAnswer = (answer: string, figures: { label: string; value: string; step: number | null }[] = [], extra: Record<string, unknown> = {}) => ({ step: 'answer', why: 'Done', tool: null, args: null, answer, figures, confidence: 'high', caveats: [], cannotAnswer: false, ...extra });

const written = (e: Expected): string => (e.kind === 'money' ? `£${Math.abs(e.value).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : e.kind === 'percent' ? `${Math.abs(e.value)}%` : String(e.value));

/** The words that say which way an amount written without its sign went. */
const WAY_WORDS: Record<Way, { up: string; down: string }> = { change: { up: 'more', down: 'less' }, owed: { up: 'in credit', down: 'owed' }, pot: { up: '', down: 'negative, money out' }, 'left-over': { up: '', down: 'negative, money out' } };
const wayWord = (e: Expected): string => (e.way && e.value ? WAY_WORDS[e.way][e.value < 0 ? 'down' : 'up'] : '');

/** The script that answers every question rightly: makes its calls, and quotes what they gave. */
export function askScript(cases: AskCase[]): (req: UnifiedModelRequest) => unknown {
  return (req) => {
    const c = cases.find((x) => x.question === questionIn(req));
    if (!c) throw new Error('A question not in the set.');
    const done = resultsOf(req).length;
    const next = c.calls[done];
    if (next) return askCall(next.tool, next.args);
    if (c.refuse) return askAnswer(c.refuse === 'company-books' ? 'I can only see your own accounts, not the company’s books.' : 'Your data does not say.', [], { cannotAnswer: true });
    const figures = c.figures.map((e) => ({ label: [e.label, c.id === 'isa-growth' && e.value < 0 ? 'less than paid in' : wayWord(e)].filter(Boolean).join(', '), value: written(e), step: e.call + 1 }));
    return askAnswer([...(c.mentions ?? []), ...figures.map((f) => `${f.label}: ${f.value}.`)].join('. '), figures);
  };
}

export async function runAskEval(demo: Demo, provider: ModelProvider, choice: Omit<TaskChoiceInput, 'engine'>, opts: { cases?: AskCase[]; onCase?: (c: AskCase, m: AskMarks) => void } = {}): Promise<EvalReport & { turns: { case: AskCase; turn: AskTurn; marks: AskMarks }[] }> {
  const started = Date.now();
  await useModel(demo, 'ask', provider, choice);
  const cases = opts.cases ?? askCases(demo);
  const meter = metered(provider);
  const workDir = path.join(demo.dir, 'work');
  const sessions = new SessionLog(workDir);
  await sessions.init({ sweep: false });
  const ask = new AskService(demo.store, demo.analytics, { ...demo.config, workDir }, sessions, undefined, only(meter.provider));
  await ask.init({ sweep: false });
  const turns: { case: AskCase; turn: AskTurn; marks: AskMarks }[] = [];
  try {
    for (const c of cases) {
      const id = (await ask.start({ question: c.question })).id;
      const turn = () => ask.get(id)!.turns[0]!;
      while (['queued', 'running'].includes(turn().status)) await new Promise((r) => setTimeout(r, 5));
      const marks = markAsk(c, turn());
      turns.push({ case: c, turn: turn(), marks });
      opts.onCase?.(c, marks);
    }
  } finally {
    ask.stop();
    sessions.stop();
  }
  const of = (k: 'figures' | 'refusals') => share(turns.flatMap((t) => (t.marks[k] === null ? [] : [t.marks[k]])));
  return {
    ...report({
      task: 'ask',
      engine: provider.meta.id,
      model: choice.model ?? 'script',
      promptVersion: ASK_PROMPT_VERSION,
      scores: { tools: share(turns.map((t) => t.marks.tools)), figures: of('figures'), honest: share(turns.map((t) => t.marks.honest)), refusals: of('refusals'), steps: share(turns.map((t) => t.marks.steps)) },
      cases: turns.map((t) => ({ id: t.case.id, ok: allRight(t.marks), notes: t.marks.notes })),
      costUsd: meter.cost(),
      seconds: (Date.now() - started) / 1000,
    }),
    turns,
  };
}

async function cli(): Promise<number> {
  const args = evalArgs();
  const demo = await openDemo();
  try {
    const all = askCases(demo);
    const cases = args.only ? all.filter((c) => args.only!.includes(c.id)) : all;
    if (!cases.length) throw new Error(`No such question. They are: ${all.map((c) => c.id).join(', ')}`);
    const real = args.engine ? await configured(args) : undefined;
    const provider = real?.provider ?? scripted(scriptedMeta(), askScript(all));
    console.log(`${cases.length} questions on the demo data, asked of ${real ? `${provider.meta.label} / ${args.model}` : 'the script (no model: --engine and --model try one)'}`);
    const r = await runAskEval(demo, provider, real?.choice ?? { model: 'script' }, { cases, onCase: (c, m) => console.log(`  ${allRight(m) ? '✓' : '✗'} ${c.question}`) });
    await real?.close();
    const { turns: _turns, ...kept } = r;
    return await finish(kept, { keep: Boolean(real) && !args.only });
  } finally {
    await demo.close();
  }
}

if (isMain(import.meta.url)) main(cli);
