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
