// ISINs (ISO 6166): the code of a share or fund, whose first two letters are the country of its issuer. A
// document's text has other codes of the same shape (a voucher's number), so one is taken for an ISIN only
// when its country exists and its check digit is right.

/** ISO 3166-1's two-letter country codes, and AN: the Netherlands Antilles, which its companies' ISINs keep. */
const COUNTRIES = new Set(
  (
    'AD AE AF AG AI AL AM AN AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ ' +
    'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
    'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM ' +
    'PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ ' +
    'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
  ).split(' '),
);

/** Whether a code is an ISIN: a country, nine letters or digits, and the check digit they give (letters as 10 to 35, every other digit from the right doubled). */
export function isIsin(code: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(code) || !COUNTRIES.has(code.slice(0, 2))) return false;
  const digits = [...code].map((c) => parseInt(c, 36)).join('');
  const sum = [...digits].reverse().reduce((x, d, i) => {
    const v = Number(d) * (i % 2 ? 2 : 1);
    return x + (v > 9 ? v - 9 : v);
  }, 0);
  return sum % 10 === 0;
}

/** A document's own number: one in ten has a right check digit by chance, and IN, RE, DO… are countries too. */
const REFERENCE = /^(?:INV|REF|DOC|VCH|PAY|STM)\d{9}$/;

/** The ISINs printed in a text, each once. */
export const isinsIn = (text: string): string[] => [...new Set(text.match(/\b[A-Z]{2}[A-Z0-9]{9}\d\b/g))].filter((c) => isIsin(c) && !REFERENCE.test(c));
