// Amounts typed in the goal, budget and balance editors, with commas or a pound sign as well as without.
// Invented values only.

import { describe, expect, it } from 'vitest';
import { amountError, amountOf, balanceAmountsOf, budgetsOf, goalAmountsOf, goalErrorsOf, NOT_AN_AMOUNT, NOT_NEGATIVE, positiveAmount } from '../src/web/lib/amount-forms';

const typed: [string, number][] = [
  ['1250', 1250],
  ['1250.', 1250],
  ['1,250.00', 1250],
  ['£1,250.50', 1250.5],
  [' 1 250 ', 1250],
  ['1,234,567.89', 1234567.89],
  ['1 234 567.8', 1234567.8],
  ['£ 12', 12],
  ['.5', 0.5],
];

describe('an amount typed in an editor', () => {
  it.each(typed)('%s is the amount it says, in each of them', (text, amount) => {
    expect(budgetsOf([{ category: '*', monthly: text }, { category: 'food', monthly: text, notes: 'Kept' }])).toEqual([{ monthly: amount }, { category: 'food', monthly: amount, notes: 'Kept' }]);
    expect(goalAmountsOf({ kind: 'savings', amount: text, months: '', price: '' })).toEqual({ targetAmount: amount });
    expect(goalAmountsOf({ kind: 'home-deposit', amount: text, months: '', price: text })).toEqual({ targetAmount: amount, propertyPrice: amount });
    expect(balanceAmountsOf({ balance: text, contributions: text, annualIncome: '' })).toEqual({ balance: amount, contributions: amount });
    expect(balanceAmountsOf({ balance: '', contributions: '', annualIncome: text })).toEqual({ balance: 0, annualIncome: amount });
  });

  it('can be owed, or nothing, as a balance only', () => {
    expect(balanceAmountsOf({ balance: '-1,200.00', contributions: '', annualIncome: '' })).toEqual({ balance: -1200 });
    expect(balanceAmountsOf({ balance: '0', contributions: '', annualIncome: '' })).toEqual({ balance: 0 });
    expect(positiveAmount('-1,200')).toBeUndefined();
    expect(positiveAmount('0')).toBeUndefined();
  });

  // A comma out of place, a part of a penny, and text that is no number.
  const slips = ['1,2', '12,34', '1,,000', ',500', '1,000,', '1234,567', '1,2345', '1,250,00', '1 2', '1,250 000', '1,250.123', '1250.001', '1.5,00'];
  it.each([...slips, '12a', '.', '£', '1.2.3', '$5', '1e3', '0x10', '££5'])('%s is none: it is said so, and nothing can be saved', (text) => {
    expect(amountError(text)).toBe(NOT_AN_AMOUNT);
    expect(amountError(text, { signed: true })).toBe(NOT_AN_AMOUNT);
    expect(goalErrorsOf({ kind: 'home-deposit', amount: text, price: text })).toEqual({ amount: NOT_AN_AMOUNT, price: NOT_AN_AMOUNT });
    expect(budgetsOf([{ category: '*', monthly: text }])).toBeNull();
    expect(goalAmountsOf({ kind: 'savings', amount: text, months: '', price: '' })).toBeNull();
    expect(goalAmountsOf({ kind: 'home-deposit', amount: '1,000', months: '', price: text })).toBeNull();
    expect(balanceAmountsOf({ balance: text, contributions: '', annualIncome: '' })).toBeNull();
    expect(balanceAmountsOf({ balance: '10', contributions: text, annualIncome: '' })).toBeNull();
    expect(balanceAmountsOf({ balance: '', contributions: '', annualIncome: text })).toBeNull();
  });

  it.each(['-1,200', '-£1,200', '£-1,200', '- 1,200'])('%s is read only in a balance, the one amount that can be owed', (text) => {
    expect(amountOf(text, { signed: true })).toBe(-1200);
    expect(amountError(text, { signed: true })).toBeUndefined();
    expect(amountOf(text)).toBeNull();
    expect(amountError(text)).toBe(NOT_NEGATIVE);
    expect(balanceAmountsOf({ balance: '10', contributions: text, annualIncome: '' })).toBeNull();
    expect(budgetsOf([{ category: '*', monthly: text }])).toBeNull();
  });

  it.each(['0', '0.00', '-1', '-250,000'])('says that a home’s price, or a goal’s amount, of %s must be more than nothing', (text) => {
    expect(goalAmountsOf({ kind: 'home-deposit', amount: '1,000', months: '', price: text })).toBeNull();
    expect(goalErrorsOf({ kind: 'home-deposit', amount: '1,000', price: text })).toEqual({ price: 'The home’s price must be more than £0' });
    expect(goalAmountsOf({ kind: 'savings', amount: text, months: '', price: '' })).toBeNull();
    expect(goalErrorsOf({ kind: 'savings', amount: text, price: text })).toEqual({ amount: 'The amount must be more than £0' });
    // A field that is not shown does not matter.
    expect(goalErrorsOf({ kind: 'emergency-fund', amount: text, price: text })).toEqual({});
  });

  it('is needed for a budget, a goal and a balance, but an empty one is not wrong', () => {
    expect(amountError('')).toBeUndefined();
    expect(goalErrorsOf({ kind: 'home-deposit', amount: '', price: ' ' })).toEqual({});
    expect(budgetsOf([{ category: '*', monthly: '' }])).toBeNull();
    expect(goalAmountsOf({ kind: 'savings', amount: '', months: '', price: '' })).toBeNull();
    expect(goalAmountsOf({ kind: 'emergency-fund', amount: '', months: '6', price: '' })).toEqual({ months: 6 });
    expect(balanceAmountsOf({ balance: '', contributions: '5', annualIncome: '' })).toBeNull();
  });
});
