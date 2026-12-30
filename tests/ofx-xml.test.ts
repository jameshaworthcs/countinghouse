import { expect, it } from 'vitest';
import { parseOfx } from '../src/server/ingest/ofx';

it('reads literal XML text without treating tags in a payee as statement fields', () => {
  const [account] = parseOfx(`<OFX><STMTRS><BANKTRANLIST>
    <STMTTRN><DTPOSTED>20260403</DTPOSTED><TRNAMT><![CDATA[-12.50]]></TRNAMT>
      <NAME><![CDATA[Books & Maps <East> &amp;]]></NAME><MEMO>Shop &amp; <![CDATA[<Cafe>]]></MEMO>
    </STMTTRN>
  </BANKTRANLIST></STMTRS></OFX>`).accounts;
  expect(account?.transactions).toMatchObject([
    { amount: -12.5, payee: 'Books & Maps <East> &amp;', raw: { MEMO: 'Shop & <Cafe>' } },
  ]);
});

it('ignores transactions inside XML comments', () => {
  const [account] = parseOfx(`<OFX><STMTRS><BANKTRANLIST>
    <!-- <STMTTRN><DTPOSTED>20260403</DTPOSTED><TRNAMT>25</TRNAMT></STMTTRN> -->
    <STMTTRN><DTPOSTED>20260403</DTPOSTED><TRNAMT>1<!-- decimal -->.25</TRNAMT></STMTTRN>
  </BANKTRANLIST></STMTRS></OFX>`).accounts;
  expect(account?.transactions.map((row) => row.amount)).toEqual([1.25]);
});

it('keeps the next field after an unfinished tag and tolerates a truncated trailer', () => {
  const [account] = parseOfx(`<OFX><STMTRS><BANKTRANLIST>
    <STMTTRN><DTPOSTED>20260403<NAME>Shop<BROKEN<TRNAMT>1.25</STMTTRN>
  </BANKTRANLIST></STMTRS></OFX>${'<!--'.repeat(1000)}${'<TAG'.repeat(1000)}`).accounts;
  expect(account?.transactions).toMatchObject([{ amount: 1.25, payee: 'Shop' }]);
});

it('keeps later transactions when the third closing tag lacks its final bracket', () => {
  const rows = Array.from({ length: 100 }, (_, i) =>
    `<STMTTRN><DTPOSTED>20260403<TRNAMT>${i + 1}</STMTTRN${i === 2 ? '' : '>'}`,
  );
  const [account] = parseOfx(`<OFX><STMTRS><BANKTRANLIST>${rows.join('')}</BANKTRANLIST></STMTRS></OFX>`).accounts;
  expect(account?.transactions).toHaveLength(100);
});

/** A statement of 100 one-line transactions, £1 to £100, with the third changed as given. */
const damagedThird = (damage: (row: string) => string) => {
  const rows = Array.from({ length: 100 }, (_, i) => {
    const row = `<STMTTRN><DTPOSTED>20260403<TRNAMT>${i + 1}<NAME>Shop ${i + 1}</STMTTRN>`;
    return i === 2 ? damage(row) : row;
  });
  const { accounts, notes } = parseOfx(`<OFX><STMTRS><BANKTRANLIST>${rows.join('')}</BANKTRANLIST><LEDGERBAL><BALAMT>5050<DTASOF>20260403</LEDGERBAL></STMTRS></OFX>`);
  return { amounts: accounts[0]!.transactions.map((t) => t.amount), closing: accounts[0]!.closingBalance, notes };
};
const all = Array.from({ length: 100 }, (_, i) => i + 1);

it.each([
  ['a cut-off name', '</STMT'],
  ['a cut-off name in brackets', '</STMT>'],
  ['no closing tag', ''],
  ['an open group inside it', '<CURRENCY><CURSYM>GBP</STMT'],
])('keeps every transaction when the third ends with %s', (_, ending) => {
  expect(damagedThird((row) => row.replace('</STMTTRN>', ending))).toEqual({ amounts: all, closing: 5050, notes: [] });
});

it.each([
  ['alone', (row: string) => row.replace('<STMTTRN>', '<STMTTRN')],
  ['before a new line', (row: string) => row.replace('<STMTTRN>', '<STMTTRN\n')],
  ['with its closing tag cut off too', (row: string) => row.replace('<STMTTRN>', '<STMTTRN').replace('</STMTTRN>', '</STMT')],
])('says a transaction was skipped when its opening tag is unfinished: %s', (_, damage) => {
  expect(damagedThird(damage)).toEqual({
    amounts: all.filter((n) => n !== 3),
    closing: 5050,
    notes: ['Transaction 3 has an unfinished opening tag; skipped'],
  });
});

it('keeps an unfinished transaction apart from the open one before it, and notes one cut off at the end', () => {
  const { accounts, notes } = parseOfx(`<OFX><STMTRS><BANKTRANLIST>
    <STMTTRN><DTPOSTED>20260403<TRNAMT>1.25</STMT<STMTTRN<DTPOSTED>20260404<TRNAMT>9<MEMO>Other</STMTTRN>
    <STMTTRN`);
  expect(accounts[0]!.transactions).toMatchObject([{ amount: 1.25, raw: { DTPOSTED: '20260403', TRNAMT: '1.25' } }]);
  expect(accounts[0]!.transactions[0]!.raw).not.toHaveProperty('MEMO');
  expect(notes).toEqual(['Transaction 2 has an unfinished opening tag; skipped', 'Transaction 3 has an unfinished opening tag; skipped']);
});
