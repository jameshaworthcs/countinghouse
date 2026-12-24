// Which figures of an answer about a company the app computed (docs/FORMULAS.md §22, "Questions about a
// company"; src/server/company-ask-figures.ts): true ones as the tools give them, box numbers and invented
// amounts that must not pass, and the amounts in the answer's own words. Every figure is invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkCompanyFigures } from '../src/server/company-ask-figures';
import type { AskStep } from '../src/shared/ask';

const step = (tool: string, result: unknown, n = 1): AskStep => ({ n, at: '', why: '', tool, args: {}, ms: 0, said: '', resultText: `Result of step ${n} (${tool}):\n${JSON.stringify(result)}` });
const ACCOUNTS = step('company_accounts', {
  period: { start: '2025-01-01', end: '2025-12-31' },
  profitAndLoss: [{ line: 'Turnover', amount: 6_000, madeOf: [{ what: 'Sales', amount: 6_000 }] }, { line: 'Other charges', amount: -200.75, madeOf: [{ what: 'Software and hosting', amount: -200.75 }] }],
  profitBeforeTax: 5_799.25,
  tax: -1_101.86,
  profit: 4_697.39,
  balanceSheet: [{ line: 'Net current assets (liabilities)', amount: 11_799.65, wholePounds: 11_800 }],
  netAssets: 10_799.65,
});
const VAT = step('company_vat', { boxes: [{ box: 1, label: 'VAT due on sales', amount: 200 }, { box: 4, label: 'VAT reclaimed', amount: 50 }, { box: 5, label: 'Net VAT', amount: 150 }], netVat: 150, direction: 'to pay to HMRC', flatRate: { turnoverWithVat: 1_200, rates: [{ percent: 11, amount: 132 }] } });
const CT = step('company_ct', { payable: 1_101.75, ct600Boxes: [{ box: 145, label: 'Turnover', amount: 6_000 }, { box: 440, label: 'Tax chargeable', amount: 1_101.75 }, { box: 160, label: 'Trading losses brought forward set against trading profits', amount: 5_000 }] });
const LOAN = step('company_director_loan', { atTheStart: { amount: 0, who: 'neither owes the other' }, atTheEnd: { amount: 1_313.13, who: 'the company owes the director' }, movements: [] });
const SUMMARY = step('company_summary', { accountsHeldNow: [{ name: 'Studio Account', balance: 4_321.09 }], reservesInTheBooksNow: 9_000, latestAccounts: { netAssets: 10_799.65 } });
const LOSS = step('company_accounts', { profitBeforeTax: -89_000, tax: 0, profit: -89_000, netAssets: -97_300, balanceSheet: [] });

const marked = (label: string, value: string, s: AskStep) => checkCompanyFigures({ answer: '', figures: [{ label, value, step: 1 }] }, [s]).figures[0]!.computed;

describe('a figure in an answer’s list', () => {
  it.each([
    ['Net assets', '£10,799.65', ACCOUNTS],
    ['Net current assets', '£11,799.65', ACCOUNTS],
    ['Net current assets (whole pounds)', '£11,800', ACCOUNTS],
    ['Profit before tax', '£5,799.25', ACCOUNTS],
    ['Profit after tax', '£4,697.39', ACCOUNTS],
    ['Profit', '£5,799.25', ACCOUNTS],
    ['Turnover', '£6,000.00', ACCOUNTS],
    ['Corporation Tax charge', '£1,101.86', ACCOUNTS],
    ['Tax', '£1,101.86', ACCOUNTS],
    ['Software and hosting', '£200.75', ACCOUNTS],
    ['Net VAT to pay', '£150.00', VAT],
    ['Net VAT (box 5)', '£150.00', VAT],
    ['VAT owed', '£150.00', VAT],
    ['Box 1', '£200.00', VAT],
    ['Flat rate', '11%', VAT],
    ['Director’s loan balance', '£1,313.13', LOAN],
    ['Loan balance at the end', '£1,313.13 owed to the director', LOAN],
    ['Bank balance', '£4,321.09', SUMMARY],
    ['Reserves', '£9,000.00', SUMMARY],
    ['Net assets', '£10,799.65', SUMMARY],
    ['Corporation Tax payable', '£1,101.75', CT],
    ['Turnover (box 145)', '£6,000', CT],
    ['Losses brought forward', '£5,000', CT],
    ['Loss for the year', '£89,000', LOSS],
    ['Net liabilities', '£97,300', LOSS],
    ['Profit (loss)', '-£89,000', LOSS],
  ])('is the app’s: %s, %s', (label, value, s) => {
    expect(marked(label, value, s)).toBe(true);
  });
  it.each([
    // A box's number is not an amount in it.
    ['Corporation Tax due', '£440.00', CT],
    ['Turnover', '£145', CT],
    ['VAT to pay', '£5', VAT],
    ['Amount', '£1', VAT],
    // Another figure of the same result.
    ['Net assets', '£11,799.65', ACCOUNTS],
    ['Net current assets', '£10,799.65', ACCOUNTS],
    ['Turnover', '£5,799.25', ACCOUNTS],
    ['Profit after tax', '£5,799.25', ACCOUNTS],
    ['Box 4', '£200.00', VAT],
    ['Net VAT', '£200.00', VAT],
    // The wrong way round.
    ['VAT to reclaim', '£150.00', VAT],
    ['Profit', '£89,000', LOSS],
    ['Net assets', '£97,300', LOSS],
    ['Loss for the year', '£4,697.39', ACCOUNTS],
    ['Software income received', '£200.75', ACCOUNTS],
    // Invented.
    ['Profit', '£99,999.99', ACCOUNTS],
    ['Net assets', '£10,799.66', ACCOUNTS],
  ])('is the model’s own: %s, %s', (label, value, s) => {
    expect(marked(label, value, s)).toBe(false);
  });
  it('is looked for in the step it names, and in any when it names none', () => {
    const at = (n: number | null) => checkCompanyFigures({ answer: '', figures: [{ label: 'Net assets', value: '£10,799.65', step: n }] }, [ACCOUNTS, step('company_vat', { netVat: 150 }, 2)]).figures[0]!;
    expect([at(1).computed, at(2).computed, at(null).computed]).toEqual([true, false, true]);
    expect(at(1)).toMatchObject({ label: 'Net assets', value: '£10,799.65', step: 1 });
  });
  it('as a property: any amount a tool gives is its own, and one a penny out is not', () => {
    fc.assert(
      fc.property(fc.integer({ min: 100, max: 99_999_999 }), (p) => {
        const s = step('company_accounts', { netAssets: p / 100 });
        const say = (x: number) => `£${(x / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 })}`;
        expect(marked('Net assets', say(p), s)).toBe(true);
        expect(marked('Net assets', say(p + 1), s)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

describe('the amounts in an answer’s words', () => {
  const madeUp = (answer: string, opts = {}) => checkCompanyFigures({ answer, figures: [] }, [ACCOUNTS, step('company_ct', { payable: 1_101.75, ct600Boxes: [{ box: 440, label: 'Tax', amount: 1_101.75 }] }, 2)], opts).madeUp;
  it('are each one a tool gave, or named', () => {
    expect(madeUp('Profit for the year was £987,654.32 and Corporation Tax is £187,654.32.')).toEqual(['£987,654.32', '£187,654.32']);
    expect(madeUp('Its profit was £4,697.39 on sales of £6,000, after costs of £200.75; net assets are £10,799.65.')).toEqual([]);
    expect(madeUp('The tax is £440.')).toEqual(['£440']);
    expect(madeUp('It is 1,101.75 pounds, or GBP 1,101.75; not 2,222.22, nor £3k.')).toEqual(['2,222.22', '£3k']);
    expect(madeUp('Signed £-987,654, bracketed £(987,654), bare 123,456 or 987k are caught too.')).toEqual(['£-987,654', '123,456', '987k']);
    expect(madeUp('It paid £5 twice: £5 and £5.00.')).toEqual(['£5']);
  });
  it('may be the question’s own, or an earlier answer’s', () => {
    expect(madeUp('A dividend of £6,000.50 is within them.', { questions: ['Can it pay a dividend of £6,000.50?'] })).toEqual([]);
    expect(madeUp('As before, net VAT was £150.', { earlier: [VAT] })).toEqual([]);
  });
  it('are not dates, per cent, box numbers or counts', () => {
    expect(madeUp('On 31 December 2025, box 440 and 3 returns, at 19.00% or 10.75 per cent.')).toEqual([]);
  });
});
