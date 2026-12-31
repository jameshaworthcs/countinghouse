import { describe, expect, it } from 'vitest';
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

const statement = (rows: string, after = '') => `<OFX><STMTRS><CURDEF>GBP<BANKTRANLIST>${rows}</BANKTRANLIST>${after}</STMTRS></OFX>`;

describe('a hostile OFX file', () => {
  it.each([
    ['its own tags', '<A>'.repeat(20_000)],
    ['tags in a statement', `<OFX><STMTRS><BANKTRANLIST>${'<EXAMPLE>'.repeat(20_000)}`],
    ['tags in a payment', statement(`<STMTTRN><DTPOSTED>20260401<TRNAMT>-1.00${'<B>'.repeat(20_000)}`)],
  ])('with 20,000 unclosed tags is refused in words (%s)', (_name, text) => {
    expect(() => parseOfx(text)).toThrow(/^This OFX file is damaged: more than 100 of its tags are open inside one another/);
  });

  it('with thousands of payments that lost their closing tags is still read', () => {
    const rows = Array.from({ length: 5_000 }, () => '<STMTTRN><DTPOSTED>20260401<TRNAMT>-1.00<MEMO>').join('');
    expect(parseOfx(statement(rows)).accounts[0]!.transactions).toHaveLength(5_000);
  });

  it.each([
    ['an endless product', '100000000.00', `9${'0'.repeat(305)}`],
    ['more pence than can be counted', '100000000.00', '1000000000'],
    ['an amount that is past counting', `9${'0'.repeat(300)}`, '1.5'],
  ])('with %s leaves that payment out and says so', (_name, amount, rate) => {
    const left: string[] = [];
    const row = (id: string, a: string, r: string) => `<STMTTRN><DTPOSTED>20260401<TRNAMT>${a}<NAME>${id}<CURRENCY><CURRATE>${r}<CURSYM>EUR</CURRENCY></STMTTRN>`;
    const { accounts, notes } = parseOfx(statement(row('EXAMPLE A', amount, rate) + row('EXAMPLE B', '-10.00', '0.85')), left);
    expect(accounts[0]!.transactions.map((t) => [t.description, t.amount])).toEqual([['EXAMPLE B', -8.5]]);
    expect(left).toEqual(['transaction 1']);
    expect(notes).toEqual([expect.stringMatching(/^Transaction 1 .*skipped$/)]);
  });

  it('keeps an amount already in the account’s currency, without what its rate cannot give', () => {
    const { accounts, notes } = parseOfx(statement(`<STMTTRN><DTPOSTED>20260401<TRNAMT>-10.00<NAME>EXAMPLE A<ORIGCURRENCY><CURRATE>0.${'0'.repeat(400)}1<CURSYM>EUR</ORIGCURRENCY></STMTTRN><STMTTRN><DTPOSTED>20260401<TRNAMT>-10.00<NAME>EXAMPLE B<ORIGCURRENCY><CURRATE>0.${'0'.repeat(200)}1<CURSYM>EUR</ORIGCURRENCY></STMTTRN>`));
    expect(accounts[0]!.transactions.map((t) => [t.amount, t.originalAmount, t.exchangeRate])).toEqual([[-10, null, null], [-10, null, null]]);
    // A rate that small is none at all, and there was no exchange to speak of.
    expect(notes).toEqual(['Transaction 2: its amount in EUR could not be worked out from its exchange rate']);
  });

  it('has no balance when it is past counting', () => {
    expect(parseOfx(statement('', `<LEDGERBAL><BALAMT>9${'0'.repeat(300)}<DTASOF>20260401</LEDGERBAL>`)).accounts[0]!.closingBalance).toBeNull();
  });
});

describe('the last day of a list and of a balance', () => {
  const read = (rows: string, end: string) => {
    const a = parseOfx(`<OFX><STMTRS><BANKTRANLIST><DTSTART>20260401<DTEND>${end}${rows}</BANKTRANLIST><LEDGERBAL><BALAMT>1.00<DTASOF>${end}</LEDGERBAL></STMTRS></OFX>`).accounts[0]!;
    return [a.periodEnd, a.balanceDate];
  };

  it('is the one written when it ends at its last second', () => {
    expect(read('', '20260405235959[0:GMT]')).toEqual(['2026-04-05', '2026-04-05']);
    expect(read('', '20260430235959.999[-5:EST]')).toEqual(['2026-04-30', '2026-04-30']);
    expect(read('', '20260405233000[0:GMT]')).toEqual(['2026-04-06', '2026-04-06']);
  });

  const paid = (at: string) => `<STMTTRN><DTPOSTED>${at}<TRNAMT>-10.00</STMTTRN>`;

  it.each([
    ['20250405233000[0:GMT]', '20250405235959[0:GMT]'],
    ['20250405235959[0:GMT]', '20250405235959[0:GMT]'],
    ['20250405235930[0:GMT]', '202504052359[0:GMT]'],
    ['20250405183000[-5:EST]', '20250405235959[0:GMT]'],
    ['20250405233000[-5:EST]', '20250405235959[-5:EST]'],
  ])('takes in a payment made after the UK’s midnight and by then (%s, by %s)', (at, end) => {
    expect(read(paid(at), end)).toEqual(['2025-04-06', '2025-04-06']);
  });

  it.each([
    ['later that day', '20250406120000[0:GMT]'],
    ['a second after', '20250406000001[0:GMT]'],
    ['a second after, by another zone’s clock', '20250405190000[-5:EST]'],
    ['with no time', '20250406'],
    ['with a time and no zone', '20250406003000'],
    ['at a midnight, which is no time', '20250406000000[0:GMT]'],
    ['days later', '20250410'],
    ['days later, with a time', '20250410001500[0:GMT]'],
  ])('is not moved by a payment %s', (_name, at) => {
    expect(read(paid(at), '20250405235959[0:GMT]')).toEqual(['2025-04-05', '2025-04-05']);
  });

  it.each([
    ['none', '', '2025-04-06'],
    ['one made by then', paid('20250405231000[0:GMT]'), '2025-04-06'],
    ['one made later', paid('20250406120000[0:GMT]'), '2025-04-05'],
    ['one with no time', paid('20250406'), '2025-04-05'],
  ])('is found the same way for a stamp before the last second (payments: %s)', (_name, rows, day) => {
    expect(read(rows, '20250405233000[0:GMT]')).toEqual([day, day]);
  });

  it.each([
    ['20250405235959[0:GMT]', '20250406120000[0:GMT]'],
    ['20250405235959[0:GMT]', '20250406'],
    ['20250405235959[0:GMT]', '20250406120000'],
    ['20250405233500[0:GMT]', '20250405234000[0:GMT]'],
  ])('gives no balance taken between two payments of a day (%s, then %s)', (end, later) => {
    const problems: string[] = [];
    const a = parseOfx(`<OFX><STMTRS><CURDEF>GBP<BANKTRANLIST>${paid(later)}${paid('20250405233000[0:GMT]')}</BANKTRANLIST><LEDGERBAL><BALAMT>99.00<DTASOF>${end}</LEDGERBAL></STMTRS></OFX>`, [], problems).accounts[0]!;
    expect([a.closingBalance, a.balanceDate, a.transactions.length]).toEqual([null, null, 2]);
    expect(problems).toEqual([expect.stringMatching(/^The balance of £99\.00 is not here, as it was taken at 00:\d\d on 6 Apr 2025, between payments/)]);
  });

  it('is moved by the payment it takes in, whatever comes on a later day', () => {
    expect(read(paid('20250410') + paid('20250405233000[0:GMT]'), '20250405235959[0:GMT]')).toEqual(['2025-04-06', '2025-04-06']);
  });
});
