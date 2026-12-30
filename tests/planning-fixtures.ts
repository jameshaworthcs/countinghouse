// Invented starting points for the Planning Lab's page (planning-ui.test.ts, planning-privacy.test.ts):
// someone with some of everything, and someone whose app has nothing in it. And a reader of its markup.

import { expect } from 'vitest';
import { emptyTaxInputs, type PlanningDefaults } from '../src/shared/planning';

export const DISCLAIMED = 'Arithmetic on assumptions, not financial or tax advice.';

const pool = { expectedReturn: 0.055, volatility: 0.12, fee: 0.004 };
const assumed = [{ key: 'inflation', label: 'Inflation (CPI)', unit: 'rate' as const, value: 0.02, source: 'fallback' as const, basis: 'Fallback: an example' }];
const none = { notes: ['Nothing is known yet.'] };

export const FULL: PlanningDefaults = {
  on: '2026-12-23',
  dateOfBirth: '1981-03-14',
  statePensionFrom: '2049-03-14',
  inputs: {
    tax: { ...emptyTaxInputs(2026), pay: 113_400, interest: 1_870.25, ukDividends: 2_310, property: 6_400, pension: 6_200, employerPension: 9_100, studentLoan: 'plan2', children: 2, carryForward: [1_250, 14_000, 31_000] },
    drawdown: {
      age: 45, retireAge: 55, toAge: 92, spending: 31_450, cash: 38_200, isa: 142_300, lisa: 21_700, gia: 47_900, giaCost: 33_100, pension: 318_600,
      payCash: 0, payIsa: 410, payLisa: 120, payGia: 0, payPension: 1_130, giaYield: 0.02, statePension: 11_973.5, schemePensions: [], otherPension: 3_350, otherPensionAge: 65, lumpSumTaken: 0,
      order: 'basic-band', taxFree: 'each-withdrawal', bands: 'inflation', scottish: false, ...pool, returnUncertainty: 0.015, cashRate: 0.03, inflation: 0.02, contributionGrowth: 0.03, statePensionGrowth: 0.03,
    },
    lisa: { balance: 21_700, paidIn: 14_400, bonus: 3_600, paying: 1_440, price: 463_500, buyOn: '2028-02-11', age: 45, ...pool, inflation: 0.02, priceGrowth: 0.03 },
    debt: {
      debts: [
        { name: 'Example mortgage', kind: 'mortgage', balance: 163_400, rate: 0.0465, payment: 1_065, ercRate: 0.03, ercFree: 0.1, ercUntil: '2029-06-30' },
        { name: 'Example card', kind: 'credit-card', balance: 2_140, rate: 0.249, payment: 95, ercRate: 0, ercFree: 0 },
      ],
      extra: 175, isaReturn: 0.058, isaLow: 0.035, isaHigh: 0.08, isaVolatility: 0.14, isaFee: 0.004, cash: 17_350, income: 4_310, spending: 2_890, essential: 1_760, incomeDrop: 1, rateRise: 0.01,
    },
  },
  seeds: { tax: { notes: ['Your pay is £113,400.00 in this example.'] }, drawdown: none, lisa: none, debt: none },
  has: { lisa: true, debts: true },
  assumptions: { drawdown: assumed, lisa: assumed, debt: assumed },
};

export const NOTHING: PlanningDefaults = {
  ...FULL,
  dateOfBirth: null,
  statePensionFrom: null,
  inputs: {
    tax: emptyTaxInputs(2026),
    drawdown: { ...FULL.inputs.drawdown, age: 40, retireAge: 67, spending: 0, cash: 0, isa: 0, lisa: 0, gia: 0, giaCost: 0, pension: 0, payIsa: 0, payLisa: 0, payPension: 0, otherPension: 0, giaYield: 0 },
    lisa: { ...FULL.inputs.lisa, balance: 0, paidIn: 0, bonus: 0, paying: 0, price: 450_000, age: 40 },
    debt: { ...FULL.inputs.debt, debts: [], cash: 0, income: 0, spending: 0, essential: 0, rateRise: 0 },
  },
  seeds: { tax: none, drawdown: none, lisa: none, debt: none },
  has: { lisa: false, debts: false },
};

interface Node {
  tag: string;
  attrs: string;
  hidden: boolean;
  open: boolean;
}
const VOID = new Set(['input', 'line', 'path', 'rect', 'circle', 'br', 'img']);

/** The text of the page with, for each piece, whether privacy mode hides it and whether it is marked as anyone's to read. */
export function pieces(html: string): { text: string; hidden: boolean; open: boolean }[] {
  const stack: Node[] = [];
  const out: { text: string; hidden: boolean; open: boolean }[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s[^<>]*?)?)(\/?)>|([^<]+)/gi)) {
    const [, close, tag, attrs = '', self, text] = m;
    const top = stack.at(-1);
    if (text !== undefined) out.push({ text: text.replace(/&#x27;/g, '’').replace(/&amp;/g, '&'), hidden: top?.hidden ?? false, open: top?.open ?? false });
    else if (close) stack.pop();
    else if (!self && !VOID.has(tag!)) stack.push({ tag: tag!, attrs, hidden: (top?.hidden ?? false) || /class="[^"]*\bsensitive\b/.test(attrs), open: (top?.open ?? false) || attrs.includes('data-public="true"') });
  }
  expect(stack).toEqual([]);
  return out;
}
