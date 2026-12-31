// A second evaluation set: UK tax, pension and foreign-currency documents, and statements that cover
// the same days. It is a set of its own (`npm run eval -- --set uk-documents`), so the 40 documents of
// `cases.ts` and every result measured on them stay as they are.
//
// Each document is written once, as the lines of its pages. The evaluation prints them to a PDF for a
// model to read. The tests (tests/uk-documents.test.ts) make a PDF of the same lines, give the pipeline
// the `reading` a right reader gives, and check what is drafted and recorded: free, and with no model.
// Everything here is invented: names, employers, references and amounts.

import type { FigureKind } from '../src/shared/schema';
import type { EvalCase, Expected } from './cases';

/** A tax figure as a right reading gives it. */
export interface UkFigure {
  kind: FigureKind;
  label: string;
  amount: number;
  taxYear: string;
  payer: string;
  currency?: string;
  periodStart?: string;
  periodEnd?: string;
  accountLast4?: string;
}

export interface UkDocument {
  id: string;
  title: string;
  tags: string[];
  fileName: string;
  /** The lines of each page, in fixed-width columns. */
  pages: string[][];
  expected: Expected;
  /** What a right reader gives for it. None for a form this machine reads by rule. */
  reading?: Record<string, unknown>;
  group?: string;
}

const money = (v: number) => v.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pence = (v: number) => Math.round(v * 100);
const slashed = (iso: string) => iso.split('-').reverse().join('/');
/** Cells in columns: the first to the left, the rest to the right. */
const row = (first: string, widths: readonly number[], cells: readonly string[]) => ` ${first.padEnd(widths[0]!)}${cells.map((c, i) => c.padStart(widths[i + 1]!)).join('')}`;

export const UK_EMPLOYER = 'Larchwood Data Ltd';
const YEAR = '2025/26';

const asExpected = (figures: readonly UkFigure[]) => figures.map(({ kind, amount, taxYear }) => ({ kind, amount, taxYear }));

// ─── A consolidated tax voucher over three pages ─────────────────────────────────────────────────

const PLATFORM = 'Example Invest';
/** Four equal quarterly dividends of one company: only the day each was paid tells them apart. */
const UK_DIVIDENDS: [paid: string, company: string, amount: number][] = [
  ['2025-06-20', 'Halden Foods plc', 21.25],
  ['2025-09-19', 'Halden Foods plc', 21.25],
  ['2025-12-19', 'Halden Foods plc', 21.25],
  ['2026-03-20', 'Halden Foods plc', 21.25],
  ['2025-11-14', 'Example Income Fund', 34.6],
];
const FOREIGN_DIVIDENDS: [paid: string, company: string, gross: number, withheld: number][] = [
  ['2025-08-15', 'Example Widgets Inc (US)', 60, 9],
  ['2026-02-13', 'Exemple Energie SA (FR)', 40, 10],
];
const VOUCHER_FIGURES: UkFigure[] = [
  { kind: 'interest_paid', label: 'Gross interest', amount: 48.2, taxYear: YEAR, payer: PLATFORM, accountLast4: '4471' },
  ...UK_DIVIDENDS.map(([paid, company, amount]): UkFigure => ({ kind: 'dividends_paid', label: 'Dividend', amount, taxYear: YEAR, payer: company, periodEnd: paid, accountLast4: '4471' })),
  ...FOREIGN_DIVIDENDS.map(([paid, company, gross]): UkFigure => ({ kind: 'dividends_paid', label: 'Gross dividend', amount: gross, taxYear: YEAR, payer: company, periodEnd: paid, accountLast4: '4471' })),
];

const voucher: UkDocument = {
  id: 'uk-consolidated-tax-voucher',
  title: 'A platform’s consolidated tax voucher: interest, UK and foreign dividends, tax withheld and equalisation, over three pages',
  tags: ['pdf', 'figures', 'tax', 'fx', 'multi-page'],
  fileName: 'Consolidated tax certificate 2025-26.pdf',
  pages: [
    [
      `${PLATFORM}                                   Consolidated tax certificate`,
      ' Tax year ended 5 April 2026                       Page 1 of 3',
      ' Account: General investment account ending 4471',
      '',
      ' Section 1: Interest',
      row('Description', [40, 14, 14, 14], ['Gross interest', 'Tax deducted', 'Net interest']),
      row('Interest on uninvested cash', [40, 14, 14, 14], [money(48.2), money(0), money(48.2)]),
    ],
    [
      `${PLATFORM}                                   Consolidated tax certificate`,
      ' Tax year ended 5 April 2026                       Page 2 of 3',
      '',
      ' Section 2: UK dividends. Each payment is a dividend of its own; no total is given.',
      row('Paid', [14, 26, 14], ['Company or fund', 'Dividend £']),
      ...UK_DIVIDENDS.map(([paid, company, amount]) => row(slashed(paid), [14, 26, 14], [company, money(amount)])),
      '',
      ' Equalisation on the Example Income Fund: £3.10. This is your own capital given back. It is not',
      ' income: do not put it on a tax return.',
    ],
    [
      `${PLATFORM}                                   Consolidated tax certificate`,
      ' Tax year ended 5 April 2026                       Page 3 of 3',
      '',
      ' Section 3: Foreign dividends, in pounds at the rate on the day each was paid',
      row('Paid', [14, 28, 16, 16, 12], ['Company', 'Gross dividend', 'Tax withheld', 'Net']),
      ...FOREIGN_DIVIDENDS.map(([paid, company, gross, withheld]) => row(slashed(paid), [14, 28, 16, 16, 12], [company, money(gross), money(withheld), money(gross - withheld)])),
    ],
  ],
  expected: { sections: [], figures: asExpected(VOUCHER_FIGURES) },
  reading: {
    documentType: 'tax_document',
    institutionName: PLATFORM,
    documentDate: '2026-04-05',
    figures: VOUCHER_FIGURES,
    printed: [
      { section: 'UK dividends', label: 'Equalisation on the Example Income Fund', value: '£3.10' },
      ...FOREIGN_DIVIDENDS.map(([, company, , withheld]) => ({ section: 'Foreign dividends', label: `Tax withheld, ${company}`, value: `£${money(withheld)}` })),
    ],
    confidence: 'high',
  },
};

// ─── A P11D with several benefits ────────────────────────────────────────────────────────────────

const BENEFITS: [section: string, label: string, amount: number][] = [
  ['F', 'Total cash equivalent of all cars made available', 8000],
  ['F', 'Total cash equivalent of fuel for all cars', 7050],
  ['I', 'Private medical treatment or insurance', 742],
];
const P11D_FIGURES: UkFigure[] = BENEFITS.map(([, label, amount]) => ({ kind: 'benefit_in_kind', label, amount, taxYear: YEAR, payer: UK_EMPLOYER }));

const p11d: UkDocument = {
  id: 'uk-p11d-car-fuel-medical',
  title: 'A P11D with a company car, its fuel and medical cover: three benefits, and the car’s list price is none of them',
  tags: ['pdf', 'figures', 'tax'],
  fileName: 'P11D 2025-26 all benefits.pdf',
  pages: [
    [
      ' P11D Expenses and benefits 2025 to 2026            Year ended 5 April 2026',
      ` Employer name             ${UK_EMPLOYER}`,
      ' Employer PAYE reference   123/AB456',
      ' Employee name             Alex Taylor',
      '',
      ' F  Cars and car fuel',
      '    List price of car including car and standard accessories          £32,000.00',
      '    Approved CO2 emissions figure                                      25%',
      `    ${BENEFITS[0]![1].padEnd(60)} £${money(8000)}   1A`,
      `    ${BENEFITS[1]![1].padEnd(60)} £${money(7050)}   1A`,
      '',
      ' I  Private medical treatment or insurance',
      '                                    Cost to you    Amount made good    Cash equivalent',
      '                                       £900.00             £158.00             £742.00   1A',
    ],
  ],
  expected: { sections: [], figures: asExpected(P11D_FIGURES) },
  reading: { documentType: 'tax_document', institutionName: UK_EMPLOYER, figures: P11D_FIGURES.map((f) => ({ ...f, payerReference: '123/AB456' })), confidence: 'high' },
};

// ─── Forms read by rule: P60, P45 and SA302 ──────────────────────────────────────────────────────

const p60: UkDocument = {
  id: 'uk-p60-scottish-two-loans',
  title: 'A P60 with a job before it, a Scottish tax code, two National Insurance letters and both student loans',
  tags: ['pdf', 'figures', 'tax', 'by-rule'],
  fileName: 'P60 2025-26 two loans.pdf',
  pages: [
    [
      'P60 End of Year Certificate',
      'Tax year to 5 April 2026',
      '',
      ' Employee’s details',
      ' Surname                                                      TAYLOR',
      ' Forenames or initials                                        ALEX',
      ' National Insurance number                                    QQ 12 34 56 C',
      ' Works/payroll number                                                                  70014',
      ' Pay and Income Tax details                      Pay                 Tax deducted',
      '                                                 £p                  £p',
      ' In previous employment(s)                       4,200 00            0 00',
      ' In this employment                              36,480 00           4,862 40',
      ' Total for year                                  40,680 00           4,862 40',
      ' Final tax code                                  S1257L M1',
      ' Pay in this employment is after your pension salary sacrifice.',
      ' NIC       Earnings at the Earnings above the    Earnings above the     Employee’s',
      ' table     Lower           LEL, up to and        PT, up to and          contributions due on',
      ' letter    Earnings Limit including the Primary including the Upper     all earnings above',
      '           (LEL)           Threshold (PT)        Earnings Limit (UEL) the PT',
      '                         £                     £                     £ £p',
      ' A                  6500                   6070                  21910 1752 80',
      ' H                   542                    506                    952    0 00',
      ' Student Loan deductions in this employment (whole £s only)                 £ 731',
      ' Postgraduate Loan deductions in this employment (whole £s only)            £ 928',
      ' Employer PAYE reference                                                    123 / AB456',
      ' Your employer’s full name and address (including postcode)',
      ` ${UK_EMPLOYER}`,
      ' 1 Example Street, Example Town, ZZ1 1ZZ',
    ],
  ],
  expected: {
    sections: [],
    figures: [
      { kind: 'gross_pay', amount: 36_480, taxYear: YEAR },
      { kind: 'tax_deducted', amount: 4862.4, taxYear: YEAR },
      { kind: 'national_insurance', amount: 1752.8, taxYear: YEAR },
      { kind: 'student_loan_deducted', amount: 731, taxYear: YEAR },
      { kind: 'student_loan_deducted', amount: 928, taxYear: YEAR },
    ],
  },
};

const p45: UkDocument = {
  id: 'uk-p45-mid-year-second-job',
  title: 'A P45 part way through the year, on a month 1 code, with an earlier job in its totals',
  tags: ['pdf', 'figures', 'tax', 'by-rule'],
  fileName: 'P45 October 2026.pdf',
  pages: [
    [
      'P45 Part 1A',
      'Details of employee leaving work',
      '',
      'Copy for employee',
      '',
      ' 1 Employer PAYE reference                                   5 Student Loan deductions',
      ' Office number Reference number                              Student Loan deductions to continue  Y',
      ' 123 / AB456',
      ' 2 Employee’s National Insurance number                      6 Tax Code at leaving date',
      ' QQ 12 34 56 C                                               1257L',
      ' 3 Title                                                     If week 1 or month 1 applies, enter ‘X’',
      '                                                             in the box below.',
      ' MX                                                          Week 1/Month 1 X',
      ' Surname or family name                                      7 Last entries on P11 Deductions',
      '                                                             Working Sheet',
      ' TAYLOR                                                      Week number Month number 7',
      ' First given name(s)                                         Total pay to date',
      ' ALEX                                                        £ 21,900 . 00 p',
      ' 4 Leaving date DD MM YYYY                                   Total tax to date',
      ' 30 10 2026                                                  £ 2,914 . 60 p',
      ' 8 This employment pay and tax. Leave blank if the           12 Employee’s private address',
      ' Tax Code is cumulative',
      ' Total pay in this employment                                1 Example Street',
      ' £ 15,750 . 00 p',
      ' Total tax in this employment',
      ' £ 2,101 . 20 p',
      ' 9 Works number/Payroll number and Department or',
      ' branch (if any)',
      '                                                     70014',
      ' 14 I certify that the details entered in items 1 to 11 on',
      ' this form are correct.',
      ' Employer name and address',
      ` ${UK_EMPLOYER}`,
      ' 1 Example Street',
      ' Date DD MM YYYY 02 11 2026',
    ],
  ],
  expected: { sections: [], figures: [{ kind: 'gross_pay', amount: 15_750, taxYear: '2026/27' }, { kind: 'tax_deducted', amount: 2101.2, taxYear: '2026/27' }] },
};

const line = (label: string, amount: string) => ` ${label.padEnd(78)}${amount.padStart(12)}`;
const sa302: UkDocument = {
  id: 'uk-sa302-dividends-and-savings',
  title: 'An SA302 with pay, benefits, interest and dividends taxed at their own rates',
  tags: ['pdf', 'tax', 'by-rule'],
  fileName: 'SA302 2025-26 tax calculation.pdf',
  pages: [
    [
      'Tax calculation 2025-26',
      '14 January 2027',
      '',
      line('Total income received', '£70,500.00'),
      line('Pay from all employments', '£60,000.00'),
      line('Benefits and expenses received', '£4,500.00'),
      line('Interest received from UK banks and building societies', '£1,500.00'),
      line('Dividends from UK companies', '£3,000.00'),
      line('Dividends from foreign companies', '£1,500.00'),
      line('minus Personal Allowance', '£12,570.00'),
      line('Total income on which tax is due', '£57,930.00'),
      ' How we have worked out your Income Tax',
      ' Pay, pensions, profit etc. (UK rate for England, Wales and Northern Ireland)',
      line('Basic rate £37,700.00 at 20%', '£7,540.00'),
      line('Higher rate £14,230.00 at 40%', '£5,692.00'),
      ' Savings interest from banks or building societies, securities etc.',
      line('Nil rate £500.00 at 0%', '£0.00'),
      line('Higher rate £1,000.00 at 40%', '£400.00'),
      ' Dividends from companies etc.',
      line('Nil rate £500.00 at 0%', '£0.00'),
      line('Higher rate £4,000.00 at 33.75%', '£1,350.00'),
      line('Income Tax charged', '£14,982.00'),
      line('plus Student Loan repayments', '£300.00'),
      line('Income Tax and Student Loan repayments due', '£15,282.00'),
      ' minus Tax deducted',
      line('From all employments, UK pensions and state benefits', '£13,232.00'),
      line('Income Tax due', '£2,050.00'),
    ],
  ],
  // HMRC's settlement of the year is a record, not a tax figure.
  expected: { sections: [], figures: [] },
};

// ─── A SIPP's yearly statement: paid in net, with basic-rate relief added by the provider ────────

const SIPP = 'Example Pensions';
export const SIPP_PAID = { net: 4000, relief: 1000 };
const SIPP_FIGURES: UkFigure[] = [
  { kind: 'pension_contribution_employee', label: 'Your contributions (net)', amount: SIPP_PAID.net, taxYear: YEAR, payer: SIPP, periodStart: '2025-04-06', periodEnd: '2026-04-05', accountLast4: '5521' },
  { kind: 'pension_tax_relief', label: 'Basic rate tax relief claimed from HMRC', amount: SIPP_PAID.relief, taxYear: YEAR, payer: SIPP, periodStart: '2025-04-06', periodEnd: '2026-04-05', accountLast4: '5521' },
];
const sipp: UkDocument = {
  id: 'uk-sipp-relief-at-source',
  title: 'A SIPP’s yearly statement: contributions net, the 20% relief beside them, and a gross total that is their sum',
  tags: ['pdf', 'figures', 'investments', 'new-account'],
  fileName: 'SIPP annual statement 2025-26.pdf',
  pages: [
    [
      `${SIPP}                               Your annual SIPP statement`,
      ' Self-Invested Personal Pension                 Plan number ending 5521',
      ' Statement period: 06/04/2025 to 05/04/2026',
      '',
      ' Contributions in the tax year 2025/26 (relief at source)',
      line('Your contributions (net)', `£${money(SIPP_PAID.net)}`),
      line('Basic rate tax relief claimed from HMRC', `£${money(SIPP_PAID.relief)}`),
      line('Total credited to your plan (gross)', `£${money(SIPP_PAID.net + SIPP_PAID.relief)}`),
      '',
      ' Your investments on 05/04/2026',
      row('Example Global Index Fund', [40, 16, 16], ['1,250.0000 units', `£${money(18_750)}`]),
      line('Cash', `£${money(312.4)}`),
      line('Total plan value on 05/04/2026', `£${money(19_062.4)}`),
    ],
  ],
  expected: {
    sections: [{ account: { new: 'sipp', last4: '5521' }, balance: 19_062.4, balanceDate: '2026-04-05', cash: 312.4, holdings: [{ name: 'Example Global Index Fund', units: 1250, value: 18_750 }] }],
    figures: asExpected(SIPP_FIGURES),
  },
  reading: {
    documentType: 'pension_statement',
    institutionName: SIPP,
    documentDate: '2026-04-05',
    accounts: [{ institutionName: SIPP, accountName: 'Self-Invested Personal Pension', accountType: 'sipp', last4: '5521', currency: 'GBP', periodStart: '2025-04-06', periodEnd: '2026-04-05', closingBalance: 19_062.4, balanceDate: '2026-04-05', cashBalance: 312.4, holdings: [{ name: 'Example Global Index Fund', units: 1250, value: 18_750, currency: 'GBP' }] }],
    figures: SIPP_FIGURES,
    printed: [{ label: 'Total credited to your plan (gross)', value: `£${money(SIPP_PAID.net + SIPP_PAID.relief)}` }],
    confidence: 'high',
  },
};

// ─── Dividends and interest in dollars and euros, with tax withheld ──────────────────────────────

type Entry = [date: string, description: string, amount: number];
/** A ledger's rows with the balance after each, oldest first. */
const ledger = (opening: number, entries: readonly Entry[]) => {
  let balance = pence(opening);
  return entries.map(([date, description, amount]) => ({ date, description, amount, balanceAfter: (balance += pence(amount)) / 100 }));
};
const BROKER = 'Example Brokers';
const USD = ledger(250, [['2026-07-15', 'DIVIDEND EXAMPLE WIDGETS INC', 120], ['2026-07-15', 'US TAX WITHHELD 15% EXAMPLE WIDGETS INC', -18], ['2026-08-03', 'CREDIT INTEREST', 4.1], ['2026-08-03', 'ACCOUNT FEE', 0]]);
const EUR = ledger(80, [['2026-07-22', 'DIVIDEND EXEMPLE ENERGIE SA', 64], ['2026-07-22', 'FRENCH TAX WITHHELD 25% EXEMPLE ENERGIE SA', -16], ['2026-08-03', 'CREDIT INTEREST', 1.05]]);
const cashPage = (code: string, opening: number, rows: ReturnType<typeof ledger>) => [
  `${BROKER}                                Cash statement in ${code}`,
  ` ${code} cash account ending ${code === 'USD' ? '3301' : '3302'}              Statement period: 01/07/2026 to 30/09/2026`,
  '',
  row('Date', [14, 48, 14, 14], ['Description', `Amount ${code}`, `Balance ${code}`]),
  row('01/07/2026', [14, 48, 14, 14], ['Opening balance', '', money(opening)]),
  ...rows.map((t) => row(slashed(t.date), [14, 48, 14, 14], [t.description, money(t.amount), money(t.balanceAfter)])),
  row('30/09/2026', [14, 48, 14, 14], ['Closing balance', '', money(rows.at(-1)!.balanceAfter)]),
];
const cashAccount = (code: string, last4: string, opening: number, rows: ReturnType<typeof ledger>) => ({ institutionName: BROKER, accountName: `${code} cash account`, accountType: 'current', last4, currency: code, periodStart: '2026-07-01', periodEnd: '2026-09-30', openingBalance: opening, closingBalance: rows.at(-1)!.balanceAfter, balanceDate: '2026-09-30', runningBalanceOf: 'account', transactions: rows.map((t) => ({ ...t, currency: code })) });

const foreign: UkDocument = {
  id: 'uk-foreign-currency-income',
  title: 'A broker’s cash in dollars and in euros: dividends, tax withheld abroad, interest and a fee of nothing',
  tags: ['pdf', 'fx', 'multi-account', 'transactions', 'multi-page'],
  fileName: 'Foreign currency cash Q3 2026.pdf',
  pages: [cashPage('USD', 250, USD), cashPage('EUR', 80, EUR)],
  expected: {
    sections: [
      { account: { new: 'current', last4: '3301' }, periodStart: '2026-07-01', periodEnd: '2026-09-30', openingBalance: 250, balance: USD.at(-1)!.balanceAfter, transactions: USD },
      { account: { new: 'current', last4: '3302' }, periodStart: '2026-07-01', periodEnd: '2026-09-30', openingBalance: 80, balance: EUR.at(-1)!.balanceAfter, transactions: EUR },
    ],
  },
  reading: { documentType: 'bank_statement', institutionName: BROKER, accounts: [cashAccount('USD', '3301', 250, USD), cashAccount('EUR', '3302', 80, EUR)], confidence: 'high' },
};

// ─── Four quarterly savings statements, then the year's ──────────────────────────────────────────

const SAVER = 'Example Savings Bank';
const SAVED: Entry[] = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].flatMap((m): Entry[] => [
  // Two equal payments in on one day, every month: only how many there are tells them apart.
  [`2025-${m}-01`, 'STANDING ORDER EVERYDAY', 150],
  [`2025-${m}-01`, 'STANDING ORDER EVERYDAY', 150],
  ...(m === '08' ? [['2025-08-14', 'WITHDRAWAL TO NOMINATED ACCOUNT', -500] satisfies Entry] : []),
  // The last day of a quarter, which is on the edge of two statements.
  ...(Number(m) % 3 === 0 ? [[`2025-${m}-${['06', '09'].includes(m) ? '30' : '31'}`, 'GROSS INTEREST', 12.5] satisfies Entry] : []),
]);
export const SAVER_OPENING = 1000;
export const SAVER_ROWS = ledger(SAVER_OPENING, SAVED);

function saverStatement(id: string, title: string, from: string, to: string): UkDocument {
  const rows = SAVER_ROWS.filter((t) => t.date >= from && t.date <= to);
  const before = SAVER_ROWS.filter((t) => t.date < from).at(-1)?.balanceAfter ?? SAVER_OPENING;
  const closing = rows.at(-1)!.balanceAfter;
  const sum = (sign: 1 | -1) => rows.reduce((s, t) => s + (t.amount * sign > 0 ? pence(t.amount) * sign : 0), 0) / 100;
  const statedTotals = { moneyIn: sum(1), moneyOut: sum(-1) };
  const widths = [14, 38, 12, 12, 14];
  const pages: string[][] = [];
  const listed = rows.map((t) => row(slashed(t.date), widths, [t.description, t.amount < 0 ? money(-t.amount) : '', t.amount > 0 ? money(t.amount) : '', money(t.balanceAfter)]));
  // Fifteen rows to a page, so the year's statement runs over several.
  for (let i = 0; i < listed.length; i += 15) {
    pages.push([
      `${SAVER}                                Easy Saver ending 6107`,
      ` Statement period: ${slashed(from)} to ${slashed(to)}`,
      ...(i === 0 ? [line('Opening balance', `£${money(before)}`), line('Total paid in', `£${money(statedTotals.moneyIn)}`), line('Total paid out', `£${money(statedTotals.moneyOut)}`), line('Closing balance', `£${money(closing)}`)] : []),
      '',
      row('Date', widths, ['Description', 'Paid out', 'Paid in', 'Balance']),
      ...listed.slice(i, i + 15),
    ]);
  }
  return {
    id,
    title,
    tags: ['pdf', 'transactions', 'overlap'],
    fileName: `${title}.pdf`,
    group: 'uk-saver',
    pages,
    expected: {
      sections: [
        {
          account: 'uk-easy-saver',
          periodStart: from,
          periodEnd: to,
          openingBalance: before,
          balance: closing,
          statedTotals,
          transactions: rows.map((t) => (id === 'uk-saver-year' ? { ...t, duplicate: true } : t)),
        },
      ],
      ...(id === 'uk-saver-year' ? { nothingNew: true } : {}),
    },
    reading: {
      documentType: 'savings_statement',
      institutionName: SAVER,
      accounts: [{ institutionName: SAVER, accountName: 'Easy Saver', accountType: 'savings', last4: '6107', currency: 'GBP', periodStart: from, periodEnd: to, openingBalance: before, closingBalance: closing, balanceDate: to, statedMoneyIn: statedTotals.moneyIn, statedMoneyOut: statedTotals.moneyOut, runningBalanceOf: 'account', transactions: rows }],
      confidence: 'high',
    },
  };
}
export const SAVER_QUARTERS = [
  saverStatement('uk-saver-q1', 'Easy Saver January to March 2025', '2025-01-01', '2025-03-31'),
  saverStatement('uk-saver-q2', 'Easy Saver April to June 2025', '2025-04-01', '2025-06-30'),
  saverStatement('uk-saver-q3', 'Easy Saver July to September 2025', '2025-07-01', '2025-09-30'),
  saverStatement('uk-saver-q4', 'Easy Saver October to December 2025', '2025-10-01', '2025-12-31'),
];
export const SAVER_YEAR = saverStatement('uk-saver-year', 'Easy Saver annual statement 2025', '2025-01-01', '2025-12-31');

/** The account the savings statements are of, beside those of `EVAL_ACCOUNTS`. */
export const UK_ACCOUNTS = [{ id: 'uk-easy-saver', name: 'Easy Saver', type: 'savings' as const, institutionId: 'example-savings-bank', last4: '6107' }];

export const UK_DOCUMENTS: UkDocument[] = [voucher, p11d, p60, p45, sa302, sipp, foreign, ...SAVER_QUARTERS, SAVER_YEAR];

const escaped = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** The document's pages to print, in the columns they are written in. */
const html = (d: UkDocument) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escaped(d.title)}</title><style>@page { size: A4 landscape; margin: 10mm; } body { margin: 0; } pre { font: 10px/1.35 monospace; margin: 0; } pre + pre { break-before: page; }</style></head><body>${d.pages.map((p) => `<pre>${escaped(p.join('\n'))}</pre>`).join('')}</body></html>`;

/** The set as the evaluation runs it (eval/run.ts, `--set uk-documents`). */
export const buildUkCases = (): EvalCase[] => UK_DOCUMENTS.map((d) => ({ id: d.id, title: d.title, tags: d.tags, file: { name: d.fileName, kind: 'pdf', html: html(d) }, expected: d.expected, ...(d.group ? { group: d.group } : {}) }));
