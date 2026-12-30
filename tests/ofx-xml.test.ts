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
