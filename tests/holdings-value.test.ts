import { expect, it } from 'vitest';
import { parseHoldingsCsv } from '../src/server/ingest/holdings-csv';

it.each(['GBX', 'GBp', 'pence', 'p'])('reads holdings and their total in %s as sterling', (unit) => {
  const rows = [
    ['Name', 'Units', 'Price (GBX)', `Value (${unit})`],
    ['Fund', '2', '125.5', '251'],
    ['Trust', '1', '300', '300'],
    ['Total', '', '', '551'],
  ];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]).toMatchObject({
    currency: 'GBP',
    closingBalance: 5.51,
    holdings: [{ price: 1.255, value: 2.51 }, { price: 3, value: 3 }],
  });
});

it('keeps a value headed GBP in pounds when the price is in pence', () => {
  const rows = [['Name', 'Units', 'Price (GBX)', 'Value (GBP)'], ['Fund', '2', '125.5', '2.51']];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]?.closingBalance).toBe(2.51);
});

it('keeps explicit pound amounts under a pence heading without a printed total', () => {
  const rows = [
    ['Name', 'Units', 'Market Value (GBX)'],
    ['Fund', '1', '150'],
    ['Trust', '2', '£3'],
    ['Bond', '1', 'GBP 2'],
  ];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]?.closingBalance).toBe(6.5);
});

it.each(['GBX', 'GBp', 'pence', 'p'])('reads book costs and gains in %s independently of prices and values', (unit) => {
  const rows = [
    ['Name', 'Units', 'Price (p)', 'Market Value (£)', `Book Cost (${unit})`, `Gain/Loss (${unit})`],
    ['Fund', '2', '125.5', '2.51', '300', '-49'],
    ['Trust', '1', '300', '3', '£2', 'GBP 1'],
    ['Total', '', '', '5.51', '', '51'],
  ];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]).toMatchObject({
    gainLoss: 0.51,
    holdings: [{ price: 1.255, value: 2.51, costBasis: 3, gain: -0.49 }, { costBasis: 2, gain: 1 }],
  });
});

it('keeps pound costs separate from a pence value and gain', () => {
  const rows = [['Name', 'Units', 'Value (p)', 'Cost (GBP)', 'Gain/Loss (GBp)'], ['Fund', '2', '251', '2', '51']];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]?.holdings).toMatchObject([{ value: 2.51, costBasis: 2, gain: 0.51 }]);
});

it.each([
  ['Market Value ($)', '', 'GBX'],
  ['Market Value', 'USD', 'GBP'],
  ['Market Value', 'USD', '£'],
])('omits sterling costs and gains for %s %s with amounts in %s', (value, currency, unit) => {
  const rows = [
    ['Name', 'Units', value, 'Currency', `Book Cost (${unit})`, `Gain/Loss (${unit})`],
    ['Fund', '2', '1000', currency, '70000', '500'],
    ['Total', '', '1000', '', '', '500'],
  ];
  expect(parseHoldingsCsv(rows, 'portfolio.csv')?.accounts[0]).toMatchObject({
    currency: 'USD',
    gainLoss: null,
    holdings: [{ value: 1000, costBasis: null, gain: null }],
  });
});
