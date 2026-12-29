import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseOfx } from '../src/server/ingest/ofx';

it.each([
  ['CURRENCY', '0.5', 'amount'],
  ['ORIGCURRENCY', '2', 'originalAmount'],
] as const)('rounds opposite half-penny amounts symmetrically for %s', (tag, rate, field) => {
  const rows = ['-1.01', '1.01'].map(
    (amount) =>
      `<STMTTRN><DTPOSTED>20260915</DTPOSTED><TRNAMT>${amount}</TRNAMT>
    <${tag}><CURSYM>EUR</CURSYM><CURRATE>${rate}</CURRATE></${tag}></STMTTRN>`,
  );
  const statement = `<OFX><STMTRS><CURDEF>GBP</CURDEF><BANKTRANLIST>${rows.join('')}</BANKTRANLIST></STMTRS></OFX>`;
  const transactions = parseOfx(statement).accounts[0]!.transactions;
  expect(transactions.map((t) => t[field])).toEqual([-0.51, 0.51]);
});

it('cancels refunds just below half a penny in both currencies', () => {
  const statement = readFileSync('tests/fixtures/currency-refunds.ofx', 'utf8');
  const rows = parseOfx(statement).accounts[0]!.transactions;
  expect.soft(rows.slice(0, 2).map((t) => t.amount)).toEqual([-0.01, 0.01]);
  expect(rows.slice(2).map((t) => t.originalAmount)).toEqual([-0.01, 0.01]);
});
