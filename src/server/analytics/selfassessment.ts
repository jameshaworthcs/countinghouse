// Self Assessment preparation: gathers, per tax year, the figures a UK SA100 return usually asks for,
// shows where each one came from, and flags gaps. It is an aid for filling the return yourself, not
// tax advice; every figure must be checked against your own records before you submit.

import { movesDirectorLoan } from '../../shared/company';
import { DEADLINE_LEAD_DAYS, DEADLINE_WARN_DAYS } from '../../shared/deadlines';
import { SA_DISCLAIMER } from '../../shared/disclaimers';
import type { Alert, MissingDaysView, SaEmployment, SaItem, SaPaymentLink, SaSection, SaSource, SelfAssessmentResponse } from '../../shared/api';
import { diffDays, formatDate, formatSpan, today, type ISODate } from '../../shared/dates';
import { formatMoney, fromMinor, subMoney, toMinor } from '../../shared/money';
import { notCountedAmounts, notCountedText } from '../../shared/not-counted';
import { withShareText } from '../../shared/ownership';
import type { Figure, HmrcRecord, SaStatus } from '../../shared/schema';
import { parseTaxYear, personalSavingsAllowance, saDeadlines, taxYearOf, taxYearParams, untaxedIncomeNoticeBy, type SaDeadline, type TaxYear } from '../../shared/uk';
import type { Store } from '../store';
import { allowances, dividendsOf, incomeRecords, interestOf, pensionTotals, reliefAtSource, unplacedText, type Unplaced } from './allowances';
import type { BalanceEngine } from './balances';
import { cgtLossBoxes, cgtYear, cryptoSales, disposalTraces, madeOn, soldApart } from './cgt';
import { childBenefitOf } from './child-benefit';
import { mySumFiguresGbp, mySumGbp, myRowPounds, rowPounds, sumFiguresGbp, sumGbp } from './fx';
import { overlapWarning } from './figure-overlap';
import { giftAidOnce } from './gift-aid';
import { employerYears, figuresOnce, jobSlug, type PaySource } from './sources';
import { jobStartedOn } from './pay';
import { rateKey, ratesOf, rateText, taxCurrencies } from './tax-currencies';
import { taxReturn } from './taxreturn';

export { SA_DISCLAIMER };

const inYear = (d: string | undefined, ty: TaxYear) => Boolean(d && d >= ty.start && d <= ty.end);

function sumFigures(store: Store, list: Figure[]): number {
  return fromMinor(sumFiguresGbp(store, list));
}

function figureSources(list: Figure[]): SaSource[] {
  return list.map((f) => ({ type: 'figure', id: f.id, label: `${f.label}${f.payer ? `, ${f.payer}` : ''}`, amount: f.amount, ...(f.date ? { date: f.date } : {}) }));
}

export function selfAssessment(store: Store, label?: string, engine?: BalanceEngine): SelfAssessmentResponse {
  const ty = (label ? parseTaxYear(label) : null) ?? taxYearOf(today());
  const params = taxYearParams(ty);
  const allow = allowances(store, ty.label, today(), engine);
  const sections: SaSection[] = [];
  const checklist: SelfAssessmentResponse['checklist'] = [];
  const mayNeedToFile: SelfAssessmentResponse['mayNeedToFile'] = [];
  // What the year holds in other currencies, and the notes on one thing: what is left out, and the rate the rest is at.
  // Every figure here is the records', so nothing you put on the return settles any of it here: what you gave
  // there is not in these figures, and what HMRC may need to hear of is no less for having a box of its own.
  // What is in a statement in pounds is counted here, by which country or not.
  const currencies = taxCurrencies(store, ty, {}).filter((c) => !c.statedBy);
  const about = (match: (id: string) => boolean) => currencies.filter((c) => match(c.id));
  const isLeft = (match: (id: string) => boolean) => about(match).some((c) => c.left.length > 0);
  const currencyNotes = (match: (id: string) => boolean) => [...about(match).flatMap((c) => c.left.map((n) => `${c.what}: ${notCountedText(n).replace(/^N/, 'n')}`)), ...ratesOf(about(match)).map(rateText)];

  // ── Employment (SA102) ──
  // Each job's pay and tax from the one source that counts (sources.ts): its P60 or another figure for
  // the whole year, else the latest of its documents to date and its payslips so far. Never two of
  // them, so nothing counts twice.
  const jobs = employerYears(store, ty);
  const withPay = jobs.filter((e) => e.chosen.gross_pay);
  const pay = withPay.map((e) => e.chosen.gross_pay!);
  const tax = jobs.flatMap((e) => (e.chosen.tax_deducted ? [e.chosen.tax_deducted] : []));
  const total = (list: PaySource[]) => fromMinor(list.reduce((x, s) => x + toMinor(s.amount), 0));
  // Where each amount came from: a document's figures, or HMRC's record of the job's payments.
  const wordOf = { pay: 'taxable pay', tax: 'tax', loan: 'student loan' };
  const sourcesOf = (list: PaySource[], what: 'pay' | 'tax' | 'loan'): SaSource[] =>
    list.flatMap((s) => [
      ...figureSources(s.figures),
      ...(s.records ?? []).map((r) => ({ type: 'hmrc' as const, id: r.id, label: `HMRC's record: ${r.employer ?? 'a payment'}${what === 'tax' ? ', tax' : ', taxable pay'}`, amount: what === 'tax' ? r.tax : r.taxablePay, date: r.payDate })),
      // A payslip's own year to date, on its own day, then each payslip counted on top of it.
      ...(s.payslipId ? [{ type: 'payslip' as const, id: s.payslipId, label: `Payslip: ${wordOf[what]} for the year to date`, amount: s.payslip?.amount ?? s.amount, date: s.payslip?.date ?? s.asOf }] : []),
      ...(s.later ?? []).map((f) => ({ type: 'figure' as const, id: f.id, label: `Payslip after it: ${wordOf[what]}`, amount: f.amount, date: f.date ?? f.periodEnd ?? s.asOf })),
    ]);
  const soFar = withPay.filter((e) => !e.chosen.gross_pay!.final);
  const taxUnknown = withPay.filter((e) => !e.chosen.tax_deducted);
  const taxSoFar = jobs.filter((e) => e.chosen.tax_deducted && !e.chosen.tax_deducted.final);
  const fromWhat = (src: PaySource) =>
    src.kind === 'payslips'
      ? `${src.label}: its P60 for ${ty.label} gives the year's figure`
      : src.kind === 'yours'
        ? 'your figure'
        : src.payslipId
          ? `the ${src.label}${src.final ? ' (the job has ended)' : `: its P60 gives the year's figure`}`
          : src.records
          ? `HMRC's record of its payments to ${formatDate(src.asOf)}${src.final ? ' (the job has ended)' : `: its P60 gives the year's figure`}`
          : src.label === 'P60'
            ? 'its P60'
            : src.kind === 'year'
              ? 'a document for the whole year'
              : `a document ${src.label}${src.final ? ' (the job has ended)' : `: its P60 gives the year's figure`}`;
  const jobNotes = withPay.map((e) => {
    const t = e.chosen.tax_deducted;
    // A figure with no exchange rate is not £0.00: its own note below gives it.
    const said = (s: PaySource, id: string) => (s.amount || !isLeft((x) => x === `${id}:${jobSlug(e.key)}`) ? formatMoney(s.amount) : 'not in pounds');
    return `${e.payer || 'An employer'}${e.payeReference ? ` (PAYE ${e.payeReference})` : ''}: pay ${said(e.chosen.gross_pay!, 'pay')}, from ${fromWhat(e.chosen.gross_pay!)}; tax ${t ? said(t, 'tax') : 'not known'}.`;
  });
  // What the year's figures came from, for the basis: "P60 figures", else each kind there is.
  const kinds = new Set(withPay.map((e) => (e.chosen.gross_pay!.label === 'P60' ? 'P60s' : e.chosen.gross_pay!.kind === 'yours' ? 'your own' : 'other documents')));
  const wholeYear = kinds.size === 1 && kinds.has('P60s') ? 'P60 figures' : `Figures for the whole year: ${[...kinds].sort().join(' and ')}`;
  const bik = figuresOnce(store, ty, 'benefit_in_kind');
  // Student loan deducted, like pay: one source per job, which can be a payslip's year to date. A payslip
  // that prints nil says nothing of a loan when you have none.
  const hasLoan = store.accounts.some((a) => a.type === 'student_loan');
  const loans = jobs.flatMap((e) => (e.chosen.student_loan_deducted ? [e.chosen.student_loan_deducted] : [])).filter((s) => s.amount || s.figures.length || hasLoan);
  const loanSoFar = loans.some((s) => !s.final);
  const loanLeft = isLeft((id) => id === 'student-loan');
  const together = jobs.filter((e) => e.loansTogether);
  // A Postgraduate Loan's repayments, which a P60 and the return give apart from a student loan's.
  const postgraduate = jobs.flatMap((e) => (e.postgraduateLoan ? [e.postgraduateLoan[0]!] : []));
  const postgraduateLeft = isLeft((id) => id === 'postgraduate-loan');
  const loanBasis = (list: PaySource[]) => (list.some((s) => !s.final) ? 'So far this year' : list.every((s) => s.label === 'P60') ? 'P60 figures' : 'Figures for the whole year');
  const salaryTx = store.transactions().filter((t) => inYear(t.date, ty) && (t.category === 'salary' || t.category === 'bonus') && t.amount > 0 && !movesDirectorLoan(t, store));
  const salaryWhat = salaryTx.some((t) => t.category === 'bonus') ? 'salary and bonus payments' : 'salary payments';
  const isPay = (id: string) => id.startsWith('pay:');
  const isTax = (id: string) => id.startsWith('tax:');
  const employment: SaItem[] = [
    {
      id: 'pay',
      label: 'Pay from employment',
      where: 'SA102 Employment: pay from this employment (from your P60/P45)',
      amount: pay.length ? total(pay) || (isLeft(isPay) ? null : 0) : null,
      status: pay.length ? (soFar.length || isLeft(isPay) ? 'check' : 'ready') : salaryTx.length ? 'missing' : 'not-applicable',
      basis: pay.length ? (soFar.length ? (soFar.length === withPay.length ? 'So far this year' : 'The year’s figures, and so far for some jobs') : wholeYear) : 'No P60 imported',
      notes: pay.length
        ? ['Use one SA102 per employer. The figure should match box "Pay" on its P60 (or P45 for a job you left).', ...jobNotes, ...currencyNotes(isPay)]
        : salaryTx.length
          ? [`${salaryTx.length} ${salaryWhat} were found in your bank data, but those are net of tax. Upload your ${ty.label} P60 to get the gross figure.`]
          : [],
      sources: sourcesOf(pay, 'pay'),
    },
    {
      id: 'paye-tax',
      label: 'UK tax taken off pay',
      where: 'SA102 Employment: UK tax taken off pay',
      amount: tax.length ? total(tax) || (isLeft(isTax) ? null : 0) : null,
      status: tax.length ? (taxUnknown.length || taxSoFar.length || isLeft(isTax) ? 'check' : 'ready') : pay.length || salaryTx.length ? 'missing' : 'not-applicable',
      basis: tax.length ? (taxUnknown.length ? 'Some jobs only' : taxSoFar.length ? 'So far this year' : 'Figures for the whole year') : 'Not found',
      notes: [
        ...(taxUnknown.length ? [`Tax taken off is not known for ${taxUnknown.map((e) => e.payer || 'an employer').join(', ')}: ${taxUnknown.length === 1 ? 'its P60 gives it' : 'their P60s give it'} (or HMRC’s page for each job, under Check your Income Tax).`] : []),
        ...currencyNotes(isTax),
      ],
      sources: sourcesOf(tax, 'tax'),
    },
    {
      id: 'bik',
      label: 'Benefits in kind',
      where: 'SA102 Employment: benefits from your P11D',
      amount: bik.length ? sumFigures(store, bik) || null : null,
      status: bik.length ? 'check' : 'not-applicable',
      basis: bik.length ? 'P11D figures' : 'None recorded',
      notes: bik.length ? ['Enter each benefit in its own box as it appears on your P11D.', ...currencyNotes((id) => id === 'benefits-in-kind')] : [],
      sources: figureSources(bik),
    },
    {
      id: 'student-loan',
      label: 'Student loan repayments deducted by employer',
      where: 'SA100 page TR 5: Student Loan repayments deducted by your employer',
      amount: loans.length ? total(loans) || (loanLeft ? null : 0) : null,
      status: loans.length ? (loanSoFar || loanLeft || together.length ? 'check' : 'ready') : hasLoan ? 'check' : 'not-applicable',
      basis: loans.length ? loanBasis(loans) : 'Not found',
      notes: loans.length ? [...together.map((e) => `${e.payer || 'An employer'}’s payslips take a Postgraduate Loan too, which may be in this figure: its P60 gives each, and each has its own box.`), ...currencyNotes((id) => id === 'student-loan')] : hasLoan ? ['You have a student loan account; the deductions are on your P60.'] : [],
      sources: sourcesOf(loans, 'loan'),
    },
    ...(postgraduate.length
      ? [
          {
            id: 'postgraduate-loan',
            label: 'Postgraduate Loan repayments deducted by employer',
            where: 'SA100 page TR 5: Postgraduate Loan repayments deducted by your employer',
            amount: total(postgraduate) || (postgraduateLeft ? null : 0),
            status: postgraduateLeft || postgraduate.some((s) => !s.final) ? ('check' as const) : ('ready' as const),
            basis: loanBasis(postgraduate),
            notes: currencyNotes((id) => id === 'postgraduate-loan'),
            sources: sourcesOf(postgraduate, 'loan'),
          },
        ]
      : []),
  ];
  sections.push({ id: 'employment', title: 'Employment', description: 'From your P60 (and P11D if you have benefits).', items: employment });
  checklist.push({ id: 'p60', done: withPay.length > 0 && !soFar.length && !taxUnknown.length, label: `P60 for ${ty.label} imported for every job`, detail: 'Drop the PDF on the Import page; the pay and tax figures are extracted.' });

  // ── Savings and investment income (SA100 TR 3) ──
  // The days of the year no document covers are the Tax year page's, by the same rule
  // (docs/FORMULAS.md §3, "Missing days"): an account with an interest statement for the year needs none.
  const interestItemNotes: string[] = [];
  let interestStatus: SaItem['status'] = allow.savings.interest > 0 ? 'ready' : 'not-applicable';
  const missingByAccount = new Map<string, MissingDaysView[]>();
  for (const m of allow.savings.missing) (missingByAccount.get(m.accountId) ?? missingByAccount.set(m.accountId, []).get(m.accountId)!).push(m);
  for (const [accountId, list] of missingByAccount) {
    interestStatus = 'check';
    const first = list[0]!;
    const days = first.noData ? `there is no data for ${formatSpan(first.from, first.to)}` : `no document covers ${list.map((m) => formatSpan(m.from, m.to)).join(', ')}`;
    const settle = list.some((m) => m.evidence === 'adds-up') ? ' Where its balances add up, confirm those days in Settings → Data health.' : '';
    interestItemNotes.push(`${store.account(accountId)?.name ?? first.name}: ${days}, so interest may be missing. The bank's annual interest statement is the reliable figure.${settle}`);
  }
  // Days you confirmed with no balances to show it count as nil: say so, with your reason.
  for (const c of allow.savings.confirmedNil) {
    interestItemNotes.push(`${c.name}: ${formatSpan(c.from, c.to)} counted as no interest on your confirmation alone${c.note ? ` (“${c.note}”)` : ''}. Any interest it paid then is not in this figure.`);
  }
  // Low pay leaves the starting rate for savings (and some personal allowance) as well as the Personal Savings Allowance.
  const taxFreeInterest = allow.savings.allowance > personalSavingsAllowance(ty, allow.savings.band) ? 'what you can earn tax-free' : 'your Personal Savings Allowance';
  if (allow.savings.interest > 0) {
    const taxFree = `${taxFreeInterest} (${formatMoney(allow.savings.allowance, { decimals: Number.isInteger(allow.savings.allowance) ? 0 : 2 })})`;
    interestItemNotes.unshift(
      allow.savings.interest > allow.savings.allowance
        ? `This is above ${taxFree}, so tax is due on ${formatMoney(subMoney(allow.savings.interest, allow.savings.allowance))}.`
        : `This is within ${taxFree}. You still enter it if you file a return.`,
    );
  }
  // With what is in none of it: for want of an exchange rate, or for you to check first.
  const [interestFound, dividendsFound] = [interestOf(store, ty), dividendsOf(store, ty)];
  const [interestUnsure, dividendsUnsure] = [interestFound.unsure, dividendsFound.unsure];
  const interestCurrency = [...currencyNotes((id) => id === 'interest' || id === 'interest-tax'), ...interestUnsure.map(unplacedText), ...interestFound.doubts];
  const dividendCurrency = [...currencyNotes((id) => /^dividends(:|$)/.test(id)), ...dividendsUnsure.map(unplacedText), ...dividendsFound.doubts];
  if (interestCurrency.length) interestStatus = 'check';
  interestItemNotes.push(...interestCurrency);
  const savingsItems: SaItem[] = [
    {
      id: 'interest',
      label: 'Untaxed UK interest',
      where: 'SA100 page TR 3: Untaxed UK interest etc.',
      amount: allow.savings.interest || null,
      status: interestStatus,
      basis: 'Interest outside ISAs and pensions, from transactions and interest statements',
      notes: interestItemNotes,
      sources: allow.savings.lines.map((l) => ({ type: l.source === 'figure' ? 'figure' : 'account', id: l.accountId ?? l.label, label: l.label, amount: l.amount })),
    },
    {
      id: 'dividends',
      label: 'Dividends from UK companies',
      where: 'SA100 page TR 3: Dividends from UK companies',
      amount: allow.dividends.amount || null,
      status: allow.dividends.amount > 0 || dividendCurrency.length ? 'check' : 'not-applicable',
      basis: 'Dividends outside ISAs and pensions',
      notes: [...(allow.dividends.amount > 0 || dividendCurrency.length ? ['Foreign dividends go on SA106 instead. Check each against its dividend voucher.'] : []), ...dividendCurrency],
      sources: allow.dividends.lines.map((l) => ({ type: l.source === 'figure' ? 'figure' : 'account', id: l.accountId ?? l.label, label: l.label, amount: l.amount })),
    },
  ];
  sections.push({ id: 'savings', title: 'Interest and dividends', description: 'Income outside ISAs and pensions. ISA interest and Premium Bond prizes are tax-free and not entered.', items: savingsItems });
  checklist.push({ id: 'interest', done: interestStatus !== 'check', label: 'Interest covered for every savings account for the whole year', detail: 'Import the statements, or the bank’s annual interest statement, for any account flagged above; days whose balances add up can be confirmed in Settings → Data health.' });

  // ── Tax reliefs (SA100 TR 4) ──
  const pen = pensionTotals(store, ty);
  const ras = reliefAtSource(store, ty, pen);
  const rasAccounts = ras.accounts;
  const rasPersonalGross = ras.personalGross;
  const band = allow.taxBand.band;
  const gift = giftAidOnce(store, ty);
  const charityTx = gift.charity;
  const giftAided = gift.aided;
  const giftFigures = gift.figures;
  const giftTotal = gift.paid;
  const reliefs: SaItem[] = [
    {
      id: 'pension-ras',
      label: 'Pension contributions with relief at source',
      where: 'SA100 page TR 4: Payments to registered pension schemes where basic rate tax relief will be claimed by your pension provider',
      amount: rasPersonalGross > 0 ? rasPersonalGross : null,
      status: rasPersonalGross > 0 || ras.doubts.length ? 'check' : 'not-applicable',
      basis: 'Your payments into SIPPs / personal pensions plus the basic-rate relief added (gross)',
      notes: [
        ...(rasPersonalGross > 0
          ? [
              'Enter the gross amount (what you paid plus the 20% the provider claimed).',
              band === 'higher' || band === 'additional'
                ? 'As a higher/additional-rate taxpayer this is how you claim the extra relief.'
                : 'At basic rate there is no extra relief, but entering it is harmless.',
              'Do not include workplace contributions taken from pay before tax (net pay / salary sacrifice).',
            ]
          : []),
        ...ras.doubts,
      ],
      sources: [...rasAccounts.map((a) => ({ type: 'account' as const, id: a.id, label: a.name })), ...figureSources(store.figures.filter((f) => ras.documents.some((s) => s.figureIds.includes(f.id))))],
    },
    {
      id: 'gift-aid',
      label: 'Gift Aid payments',
      where: 'SA100 page TR 4: Gift Aid payments made in the year to 5 April',
      amount: giftTotal > 0 ? giftTotal : null,
      status: giftTotal > 0 ? 'check' : charityTx.length ? 'check' : 'not-applicable',
      basis: 'Donations tagged "gift-aid" plus Gift Aid figures from documents',
      notes:
        charityTx.length > giftAided.length
          ? [`${charityTx.length - giftAided.length === 1 ? '1 charity payment is' : `${charityTx.length - giftAided.length} charity payments are`} not tagged "gift-aid". Tag the ones you Gift Aided on the Transactions page.`]
          : [],
      sources: [
        ...giftAided.map((t) => ({ type: 'transaction' as const, id: t.id, date: t.date, label: t.payee ?? t.description, amount: fromMinor(t.giftPence) })),
        ...figureSources(giftFigures),
      ],
    },
  ];
  sections.push({ id: 'reliefs', title: 'Pension contributions and charity', description: 'Reliefs you claim on the return.', items: reliefs });
  if (rasAccounts.length || ras.documents.length) checklist.push({ id: 'pension', done: pen.lines.length > 0, label: 'Pension contributions recorded for the year', detail: 'Import SIPP / pension statements showing contributions and tax relief.' });
  if (charityTx.length) checklist.push({ id: 'gift-aid', done: charityTx.length === giftAided.length, label: 'Gift Aided donations tagged', detail: 'Tag Gift Aided donations with "gift-aid" on the Transactions page.' });

  // ── Other income and charges ──
  const other: SaItem[] = [];
  const benefit = childBenefitOf(store, ty);
  const hasBenefit = benefit.rows.length > 0 || benefit.figures.length > 0;
  if (hasBenefit) {
    other.push({
      id: 'hicbc',
      label: 'Child Benefit received (High Income Child Benefit Charge)',
      where: 'SA100 page TR 5: High Income Child Benefit Charge',
      amount: benefit.amount,
      status: 'check',
      basis: !benefit.figures.length ? 'Child Benefit payments found in your bank data' : benefit.rows.length ? 'Child Benefit figures from your documents, and payments in your bank data on days they do not cover' : 'Child Benefit figures from your documents',
      notes: [
        `The charge applies if you or your partner have adjusted net income over £${params.hicbc.threshold.toLocaleString('en-GB')}, rising to the full amount of the benefit at £${params.hicbc.fullAt.toLocaleString('en-GB')}.`,
        ...(benefit.replaced.length ? [`Not counted, as another figure covers the same days: ${benefit.replaced.map((f) => formatMoney(f.amount, { currency: f.currency })).join(', ')}.`] : []),
        ...(benefit.overlap ? ['Two of the figures cover some of the same days: check that nothing is counted twice.'] : []),
      ],
      sources: [...figureSources(benefit.figures), ...benefit.rows.map((t) => ({ type: 'transaction' as const, id: t.id, date: t.date, label: t.description, amount: rowPounds(store, t) }))],
    });
  }
  const side = store.transactions().filter((t) => inYear(t.date, ty) && t.category === 'side-income' && t.amount > 0 && !movesDirectorLoan(t, store));
  const sideFigures = figuresOnce(store, ty, 'self_employment_income');
  const sideTotal = fromMinor(sumGbp(store, side) + sumFiguresGbp(store, sideFigures));
  const sideLeft = isLeft((id) => id === 'side-income');
  if (sideTotal > 0 || sideLeft) {
    other.push({
      id: 'self-employment',
      label: 'Self-employment / side income (turnover)',
      where: 'SA103S Self-employment (short)',
      amount: sideTotal || null,
      status: 'check',
      basis: 'Transactions categorised "Side income"',
      notes: [
        ...currencyNotes((id) => id === 'side-income'),
        sideLeft
          ? `The rest is ${formatMoney(sideTotal)}. The trading allowance covers up to £${params.tradingAllowance.toLocaleString('en-GB')} of it all together.`
          : params.tradingAllowance && sideTotal <= params.tradingAllowance
          ? `Under £${params.tradingAllowance.toLocaleString('en-GB')}: the trading allowance may mean you do not need to declare it.`
          : `Over the £${params.tradingAllowance.toLocaleString('en-GB')} trading allowance: record expenses as well (or deduct the allowance instead of expenses). Above £2,500 you must register for Self Assessment.`,
      ],
      sources: side.slice(0, 50).map((t) => ({ type: 'transaction' as const, id: t.id, date: t.date, label: t.payee ?? t.description, amount: rowPounds(store, t) })),
    });
    if (sideTotal > params.tradingAllowance) mayNeedToFile.push({ reason: `Self-employment income over £${params.tradingAllowance.toLocaleString('en-GB')}`, detail: `${formatMoney(sideTotal)} of side income this tax year. Sole traders earning more than this must send a return.`, requiresNotice: true });
  }
  // Rent: the property allowance is on all of it, so on what the year's documents come to together.
  const rents = figuresOnce(store, ty, 'rental_income');
  if (rents.length) {
    const rent = sumFigures(store, rents);
    const allowance = formatMoney(params.propertyAllowance, { decimals: 0 });
    const over = rent > params.propertyAllowance;
    const left = isLeft((id) => id === 'rent');
    other.push({
      id: 'property',
      label: 'Rent from property',
      where: 'SA105 UK property',
      amount: rent || null,
      status: 'check',
      basis: 'Rental income figures from your documents',
      notes: [
        ...currencyNotes((id) => id === 'rent'),
        ...(!params.propertyAllowance
          ? []
          : over
            ? [`Over the ${allowance} property allowance: record your costs as well (or deduct the allowance instead of them).`]
            : left
              ? [`The ${allowance} property allowance is for all of it together.`]
              : [`Within the ${allowance} property allowance, which is for all your rent of the year before any costs: you may not need to declare it.`]),
        'Check that each figure is the rent before costs, and your own share of it if you let the property with someone else.',
      ],
      sources: figureSources(rents),
    });
    if (over)
      mayNeedToFile.push({
        reason: params.propertyAllowance ? `Rent over the ${allowance} property allowance` : 'Rent from property',
        detail: `${formatMoney(rent)} of rent this tax year. If you send a return, it goes on the UK property pages. If not, HMRC must hear of it by ${formatDate(untaxedIncomeNoticeBy(ty))}: GOV.UK (“Renting out your property”) says whether to contact it or to register for a return. Rent from a lodger is different: up to ${formatMoney(params.rentARoomLimit, { decimals: 0 })} a year for furnished rooms in your own home (${formatMoney(params.rentARoomLimit / 2, { decimals: 0 })} if you share the income) is tax-free under the Rent a Room Scheme, with nothing to report.`,
        requiresNotice: true,
      });
  }
  // Sales outside ISAs and pensions: their gains from your trades where they can be worked out (./cgt.ts), else a platform's own.
  const cg = cgtYear(store, ty);
  const coins = cryptoSales(store, ty).map((x) => x.t);
  const giaSales = [...store.accounts.filter((a) => a.type === 'gia').flatMap((a) => store.transactions(a.id).filter((t) => inYear(madeOn(t), ty) && t.category === 'trade' && t.amount > 0)), ...coins.filter((t) => t.amount > 0)];
  const byTrades = cg.basis === 'trades' || cg.basis === 'part';
  const crypto = coins.filter((t) => t.amount > 0);
  const exempt = toMinor(params.cgtAnnualExemptAmount);
  const proceedsLimit = params.cgtReportingProceeds ?? params.cgtAnnualExemptAmount * 4;
  // Before the costs of selling, whoever's gains are counted: what the limit is on (TMA 1970 s8C).
  const grossMinor = cg.disposals.length ? cg.grossMinor + mySumGbp(store, crypto) : mySumGbp(store, giaSales);
  const lacking = cg.disposals.length ? cg.problems : cg.problems.filter((p) => p.code !== 'unread-trade');
  const netMinor = cg.gainsMinor - cg.lossesMinor;
  if (giaSales.length || coins.length || cg.disposals.length || lacking.length || cg.basis === 'platform') {
    const done = cg.basis === 'trades' && !coins.length;
    const past = cgtLossBoxes(store, ty, cg.gainsMinor, cg.lossesMinor);
    const limits = `The annual exempt amount is ${formatMoney(params.cgtAnnualExemptAmount, { decimals: 0 })}; you must report if gains exceed it, or, if you are registered for Self Assessment, if total sale proceeds exceed ${formatMoney(proceedsLimit, { decimals: 0 })}.`;
    other.push({
      id: 'capital-gains',
      label: 'Disposals in taxable accounts',
      where: 'SA108 Capital gains summary',
      // The net gain, once every sale is worked out: part of it would look like the whole.
      amount: done ? fromMinor(netMinor) : null,
      status: done && !past.check && !soldApart(store, cg).problems.length ? 'ready' : 'check',
      basis: byTrades ? 'Your trades: gains less losses, matched by HMRC’s share rules' : 'Sales in general investment or crypto accounts',
      notes: [
        ...currencyNotes((id) => id === 'sales' || id === 'gains' || id === 'losses'),
        ...(byTrades
          ? [`${cg.count} ${cg.count === 1 ? 'disposal' : 'disposals'} for ${formatMoney(fromMinor(cg.grossMinor))}: ${formatMoney(fromMinor(cg.gainsMinor))} of gains and ${formatMoney(fromMinor(cg.lossesMinor))} of losses${done ? '' : ' worked out so far'}.`, ...cg.problems.map((p) => p.text), ...(past.check ? [past.check] : []), ...soldApart(store, cg).problems.map((p) => p.text), ...(coins.length ? ['Gains on crypto are not worked out here.'] : []), limits]
          : [...lacking.map((p) => p.text), `Gains are not calculated here${giaSales.length ? ': these sales do not say what was sold and how many units' : ''}. ${limits}`]),
      ],
      sources: byTrades
        ? disposalTraces(store, cg, (d) => d.gain, undefined, { gains: true }).map((t) => ({ type: 'transaction' as const, id: t.ref?.id ?? t.disposal!.id, date: t.date!, label: t.label, ...(t.amount === undefined ? {} : { amount: t.amount }) }))
        : giaSales.slice(0, 30).map((t) => ({ type: 'transaction' as const, id: t.id, date: t.date, label: withShareText(t.description, store.account(t.accountId)), amount: myRowPounds(store, t) })),
    });
    const said = `${formatMoney(fromMinor(cg.gainsMinor))} of gains${cg.lossesMinor ? ` and ${formatMoney(fromMinor(cg.lossesMinor))} of losses` : ''}${cg.basis === 'part' ? `, ${cg.platform.length ? 'some of it by a platform’s own figures, and ' : 'with '}something still to check` : cg.basis === 'platform' ? ', by your platform’s own figures' : ''}`;
    const allowance = formatMoney(params.cgtAnnualExemptAmount, { decimals: 0 });
    if (netMinor > exempt) {
      // Losses of earlier years bring them down to the exempt amount: then there is no tax to tell HMRC of by itself.
      const due = netMinor - past.usedMinor > exempt;
      mayNeedToFile.push({ reason: `Capital gains over ${allowance} annual exempt amount`, detail: `${said} this tax year.${past.usedMinor ? ` ${formatMoney(fromMinor(past.usedMinor))} of earlier years’ losses ${due ? 'come off them' : 'bring them down to it'}.` : ''} They go on the Capital Gains pages of a Self Assessment return${due ? (past.usedKnown ? ', with tax to pay' : ', and there may be tax to pay: how much of earlier years’ losses is left is not known') : ''}.`, requiresNotice: due });
    } else if (cg.gainsMinor > exempt) {
      mayNeedToFile.push({ reason: `Capital gains over ${allowance} before losses (must report if registered for Self Assessment)`, detail: `${said} this tax year. The losses bring them within the annual exempt amount, so there is no tax to pay, but a return must have them.`, requiresNotice: false });
    }
    if (grossMinor > toMinor(proceedsLimit)) mayNeedToFile.push({ reason: `Disposal proceeds over ${formatMoney(proceedsLimit, { decimals: 0 })} (must report if registered for Self Assessment)`, detail: `${formatMoney(fromMinor(grossMinor))} of sales this tax year, before the costs of selling. If you send a return, it must have them, whatever they gained.`, requiresNotice: false });
  }
  if (other.length) sections.push({ id: 'other', title: 'Other income and charges', description: 'Only shown when something in your data suggests it applies.', items: other });

  // ── Do you need to file? (hints only; gov.uk/check-if-you-need-tax-return is the authority) ──
  if (allow.savings.interest > params.savingsReturnThreshold) {
    const threshold = formatMoney(params.savingsReturnThreshold, { decimals: 0 });
    mayNeedToFile.push({
      reason: `Savings interest over ${threshold}`,
      detail: `You earned ${formatMoney(allow.savings.interest)} in savings interest. Above ${threshold} before allowances, you must report it on a Self Assessment return. If you do not usually send one, register by ${formatDate(untaxedIncomeNoticeBy(ty))}.`,
      requiresNotice: true,
    });
  } else if (allow.savings.interest > allow.savings.allowance) {
    mayNeedToFile.push({
      reason: `Interest above ${taxFreeInterest}`,
      detail: 'HMRC usually collects the tax through your tax code or sends a tax calculation (simple assessment). You can also declare it on a return.',
      requiresNotice: false,
    });
  }
  if (allow.dividends.amount > allow.dividends.allowance) {
    // gov.uk, "How to report tax on dividends": over £10,000 a return; up to it, through your tax code.
    const noticeBy = formatDate(untaxedIncomeNoticeBy(ty));
    const threshold = formatMoney(params.dividendsReturnThreshold, { decimals: 0 });
    mayNeedToFile.push(
      allow.dividends.amount > params.dividendsReturnThreshold
        ? { reason: `Dividends over ${threshold}`, detail: `${formatMoney(allow.dividends.amount)} of dividends this tax year: above ${threshold} you must send a Self Assessment return. If you do not usually send one, register by ${noticeBy}.`, requiresNotice: true }
        : {
            reason: 'Dividends over the dividend allowance',
            detail: `${formatMoney(allow.dividends.amount)} of dividends, over the ${formatMoney(allow.dividends.allowance, { decimals: 0 })} allowance. If you send a return, they go on it. If not, HMRC must hear of them by ${noticeBy}: ask it to collect the tax through your tax code, or call its helpline.`,
            requiresNotice: true,
          },
    );
  }
  // Documents in none of that: with them it could be over.
  const couldPass = (list: Unplaced[], counted: number, allowance: number) => list.length > 0 && (list.some((u) => u.noRate) || toMinor(counted) + mySumFiguresGbp(store, list.map((u) => u.figure)) > toMinor(allowance));
  // Over the limit only with them: said here, as the reason above is for what is counted. No allowance matters to it.
  const interestCouldNeedReturn = allow.savings.interest <= params.savingsReturnThreshold && toMinor(allow.savings.interest) + mySumFiguresGbp(store, interestUnsure.map((u) => u.figure)) > toMinor(params.savingsReturnThreshold);
  if (interestCouldNeedReturn || couldPass(interestUnsure, allow.savings.interest, allow.savings.allowance)) {
    const filing = `With ${interestUnsure.length === 1 ? 'it' : 'them'}, your savings interest could be over ${formatMoney(params.savingsReturnThreshold, { decimals: 0 })} before allowances, which you must report on a Self Assessment return. If it is and you do not usually send one, register by ${formatDate(untaxedIncomeNoticeBy(ty))}.`;
    mayNeedToFile.push({ reason: 'Interest to check', detail: [...interestUnsure.map(unplacedText), ...(interestCouldNeedReturn ? [filing] : [])].join(' '), requiresNotice: interestCouldNeedReturn });
  }
  if (couldPass(dividendsUnsure, allow.dividends.amount, allow.dividends.allowance)) mayNeedToFile.push({ reason: 'Dividends to check', detail: dividendsUnsure.map(unplacedText).join(' '), requiresNotice: true });
  // Pay from abroad with no document: no less to tell HMRC of once it has an exchange rate (below, without one).
  const income = incomeRecords(store, ty);
  const fromAbroad = [...income.takeHome, ...income.bonuses].filter((t) => store.account(t.accountId)?.currency !== 'GBP' && rowPounds(store, t) > 0);
  if (fromAbroad.length) mayNeedToFile.push({ reason: 'Pay in another currency with no P60', detail: `${formatMoney(fromMinor(sumGbp(store, fromAbroad)))} of pay and bonuses in other currencies, with no document that says UK tax was taken off. If none was, it goes on a return.`, requiresNotice: true });
  if (rasPersonalGross > 0 && (band === 'higher' || band === 'additional')) {
    mayNeedToFile.push({ reason: 'Higher-rate relief on pension contributions', detail: 'Claim the extra relief on relief-at-source contributions via your return (or by contacting HMRC).', requiresNotice: false });
  }
  // Income or sales in a currency with no exchange rate: in no figure above, so what they mean for a return
  // is not known. Tax taken off, reliefs and losses are not income, and are said beside their own figures.
  const noRate = [...new Set(currencies.flatMap((c) => c.left.map((n) => n.currency)))].sort();
  for (const currency of noRate) {
    for (const [group, reason, means] of [['income', 'Income', 'It may mean you need to send a return.'], ['sales', 'Sales', 'They may be over the limits for reporting capital gains.']] as const) {
      const items = currencies.filter((c) => c.group === group && c.left.some((n) => n.currency === currency));
      if (!items.length) continue;
      const list = items.map((c) => `${c.what} (${c.left.filter((n) => n.currency === currency).map(notCountedAmounts).join('; ')})`).join(', ');
      mayNeedToFile.push({ reason: `${reason} in ${currency} not counted`, detail: `In none of these figures, as ${currency} has no exchange rate in Settings: ${list}. ${means}`, requiresNotice: items.some((c) => c.notice) });
    }
  }
  if (noRate.length) checklist.push({ id: 'currency', done: false, label: `Exchange rate for ${noRate.join(' and ')} set`, detail: 'Money in a currency with no rate in Settings is in none of these figures.' });
  // Checked when you have said so, or when your own figures leave nothing on the return at that rate to check.
  const entries = store.taxReturn(ty.label)?.entries ?? {};
  const rates = ratesOf(currencies);
  const onReturn = rates.length ? ratesOf(taxCurrencies(store, ty, entries)) : [];
  for (const r of rates) checklist.push({ id: `exchange-rate-${r.currency.toLowerCase()}${r.from === 'settings' ? '' : `-${r.from}`}`, done: entries[rateKey(r)]?.value === true || !onReturn.some((x) => rateKey(x) === rateKey(r)), label: `Exchange rate${r.from === 'dated' ? 's' : ''} for ${r.currency} checked`, detail: rateText(r) });
  if (hasBenefit) mayNeedToFile.push({ reason: 'Child Benefit received', detail: `You may owe the High Income Child Benefit Charge if your or your partner's income is over £${params.hicbc.threshold.toLocaleString('en-GB')}.`, requiresNotice: false });
  checklist.push({
    id: 'band',
    done: allow.taxBand.basis === 'documents',
    label: `Tax band worked out from your pay (${allow.taxBand.band === 'none' ? 'no tax band' : `${allow.taxBand.band} rate`}${allow.taxBand.basis === 'documents' ? '' : allow.taxBand.basis === 'estimate' ? ', estimated' : ', at least'})`,
    detail: 'Import your P60 so the band, the Personal Savings Allowance and the pension relief hints rest on your gross pay.',
  });

  // ── One SA102 page per job: its pay, tax and student loan from the source that counts, its PAYE
  // reference, and the days it started or ended within the year. ──
  const employments: SaEmployment[] = withPay.map((e) => {
    const p = e.chosen.gross_pay!;
    const t = e.chosen.tax_deducted;
    const sl = e.chosen.student_loan_deducted;
    const started = e.employmentId ? jobStartedOn(store, e.employmentId) : undefined;
    return {
      key: e.key,
      ...(e.employmentId ? { employmentId: e.employmentId } : {}),
      employer: e.payer || 'An employer',
      ...(e.payeReference ? { payeReference: e.payeReference } : {}),
      pay: p.amount,
      tax: t ? t.amount : null,
      studentLoan: sl ? sl.amount : null,
      ...(e.postgraduateLoan ? { postgraduateLoan: e.postgraduateLoan[0]!.amount } : {}),
      ...(started && started >= ty.start && started <= ty.end ? { startedOn: started } : {}),
      ...(e.endedOn && e.endedOn >= ty.start && e.endedOn <= ty.end ? { endedOn: e.endedOn } : {}),
      final: p.final,
      basis: fromWhat(p),
      sources: [...sourcesOf([p], 'pay'), ...(t ? sourcesOf([t], 'tax') : [])],
    };
  });

  // ── HMRC's working out of the year (a settlement record), and the bank payments that settled it:
  // a payment of the amount, to HMRC, within 7 days of the day the page gives; a refund of the amount
  // from HMRC, after the calculation and within 120 days of it. ──
  const settled = store.hmrc
    .filter((r): r is Extract<HmrcRecord, { type: 'settlement' }> => r.type === 'settlement' && r.taxYear === ty.label)
    .sort((a, b) => a.asOf.localeCompare(b.asOf))
    .at(-1);
  const toHmrc = store.transactions().filter((t) => /\bHMRC\b|HM REVENUE|INLAND REVENUE/i.test(`${t.description} ${t.payee ?? ''} ${t.counterpartyName ?? ''}`));
  const link = (t: { id: string; accountId: string; date: string; amount: number }): SaPaymentLink => ({ transactionId: t.id, accountId: t.accountId, date: t.date, amount: t.amount });
  const settlement: SelfAssessmentResponse['settlement'] = settled
    ? (() => {
        const used = new Set<string>();
        const payments = settled.payments.map((p) => {
          const t = toHmrc
            .filter((x) => !used.has(x.id) && x.amount < 0 && toMinor(-x.amount) === toMinor(p.amount) && Math.abs(diffDays(x.date, p.date)) <= 7)
            .sort((a, b) => Math.abs(diffDays(a.date, p.date)) - Math.abs(diffDays(b.date, p.date)))[0];
          if (t) used.add(t.id);
          return { date: p.date, amount: p.amount, how: p.how, ...(t ? { paidFrom: link(t) } : {}) };
        });
        const refund =
          settled.outcome === 'overpaid' && settled.amount
            ? toHmrc.filter((x) => x.amount > 0 && toMinor(x.amount) === toMinor(settled.amount!) && (!settled.calculatedOn || (x.date >= settled.calculatedOn && diffDays(settled.calculatedOn, x.date) <= 120))).sort((a, b) => a.date.localeCompare(b.date))[0]
            : undefined;
        return {
          outcome: settled.outcome,
          ...(settled.amount !== undefined ? { amount: settled.amount } : {}),
          ...(settled.calculatedOn ? { calculatedOn: settled.calculatedOn } : {}),
          outstanding: settled.outstanding,
          asOf: settled.asOf,
          payments,
          ...(refund ? { refund: link(refund) } : {}),
        };
      })()
    : undefined;

  // ── The year on your National Insurance record, as HMRC's page last showed it. ──
  const niYear = store.hmrc
    .filter((r): r is Extract<HmrcRecord, { type: 'ni-year' }> => r.type === 'ni-year' && r.taxYear === ty.label)
    .sort((a, b) => a.asOf.localeCompare(b.asOf))
    .at(-1);

  const now = today();
  const owner = ownerStatusOf(store, ty.label);
  const result = taxReturn(store, ty.label, engine, now);
  return {
    taxYear: {
      label: ty.label,
      start: ty.start,
      end: ty.end,
      filingDeadline: `${ty.startYear + 2}-01-31`,
      paymentDeadline: `${ty.startYear + 2}-01-31`,
    },
    disclaimer: SA_DISCLAIMER,
    sections,
    employments,
    deadlines: saDeadlines(ty).map((d) => ({ ...d, passed: d.date < now, done: deadlineDone(d.kind, owner) })),
    ownerStatus: owner,
    ...(settlement ? { settlement } : {}),
    ...(niYear ? { ni: { status: niYear.status, ...(niYear.voluntaryCost !== undefined ? { voluntaryCost: niYear.voluntaryCost } : {}), ...(niYear.payBy ? { payBy: niYear.payBy } : {}), ...(niYear.text ? { text: niYear.text } : {}), asOf: niYear.asOf } } : {}),
    checklist,
    mayNeedToFile,
    taxReturn: result,
    overlapWarning: result ? undefined : overlapWarning(store, ty, [rents, sideFigures, bik, giftFigures]),
  };
}

// ─── What you told the app, and the alerts it drives (FORMULAS.md §11, "Self Assessment alerts") ──

type OwnerStatus = SelfAssessmentResponse['ownerStatus'];

/** What you told the app about a tax year's Self Assessment (profile.selfAssessment). */
export function ownerStatusOf(store: Store, label: string): OwnerStatus {
  const sa = store.profile.selfAssessment;
  const year = sa?.years?.[label];
  return { sendsReturns: sa?.sendsReturns === true, ...(year ? { status: year.status, updatedAt: year.updatedAt, ...(year.note ? { note: year.note } : {}) } : {}) };
}

/** Statuses that leave nothing more to do for the year. */
const SETTLED: ReadonlySet<SaStatus> = new Set(['not-needed', 'told-hmrc', 'paid']);

/**
 * Whether what you told the app means a deadline is done: telling HMRC is done once you send returns
 * every year or set any status; sending the return once it is sent (or not needed); paying once paid.
 */
export function deadlineDone(kind: SaDeadline['kind'], owner: OwnerStatus): boolean {
  const s = owner.status;
  // The July payment on account is the next year's, worked out from this return: paying this year's
  // tax does not do it; only a year with no return has none.
  if (kind === 'second-payment-on-account') return s === 'not-needed' || s === 'told-hmrc';
  if (s && SETTLED.has(s)) return true;
  if (kind === 'register') return owner.sendsReturns || s !== undefined;
  if (kind === 'paper' || kind === 'online-through-code' || kind === 'online') return s === 'filed';
  return false;
}

/** An alert shows from this many days before its deadline, and is a warning from 14 before it (shared/deadlines.ts). */
const ALERT_LEAD_DAYS = DEADLINE_LEAD_DAYS;
const ALERT_WARN_DAYS = DEADLINE_WARN_DAYS;

/**
 * The Overview's alerts for a tax year's Self Assessment, from its computed position and what you told
 * the app: tell HMRC (or register) by the notice date when something in your data needs it; else, when
 * you send returns, send the return and pay by 31 January. One alert at most; none once done.
 */
export function selfAssessmentAlerts(sa: SelfAssessmentResponse, now: ISODate): Alert[] {
  const owner = sa.ownerStatus;
  if (owner.status && SETTLED.has(owner.status)) return [];
  const label = sa.taxYear.label;
  const slug = label.replace('/', '-');
  const deadline = (kind: SaDeadline['kind']) => sa.deadlines.find((d) => d.kind === kind);
  const action = { label: 'Self Assessment', href: `/tax/self-assessment?year=${encodeURIComponent(label)}` };
  const check = 'Check the figures yourself; GOV.UK is the authority. Once it is done, say so on the Self Assessment page.';
  const level = (days: number): Alert['level'] => (days <= ALERT_WARN_DAYS ? 'warning' : 'info');

  const register = deadline('register');
  const needs = sa.mayNeedToFile.filter((m) => m.requiresNotice);
  if (register && !register.done && needs.length) {
    const days = diffDays(now, register.date);
    if (days > ALERT_LEAD_DAYS) return [];
    return [
      {
        id: `sa-register-${slug}`,
        level: level(days),
        title: days < 0 ? `${label} income HMRC needed to hear of by ${formatDate(register.date)}` : `Tell HMRC about your ${label} income by ${formatDate(register.date)}`,
        detail: `${needs.map((m) => m.detail).join(' ')} ${check}`,
        action,
      },
    ];
  }
  const sending = owner.sendsReturns || owner.status === 'registered' || owner.status === 'filed';
  // Sending returns every year says nothing of a year with nothing in your data, unless you set its status.
  if (!owner.status && !sa.employments.length && !sa.mayNeedToFile.length) return [];
  const next = owner.status === 'filed' ? deadline('pay') : deadline('online');
  if (!sending || !next || next.done) return [];
  const days = diffDays(now, next.date);
  if (days > ALERT_LEAD_DAYS) return [];
  const due = formatDate(next.date);
  return [
    {
      id: `sa-${owner.status === 'filed' ? 'pay' : 'file'}-${slug}`,
      level: level(days),
      title:
        owner.status === 'filed'
          ? days < 0
            ? `Your ${label} Self Assessment tax was due on ${due}`
            : `Pay your ${label} Self Assessment tax by ${due}`
          : days < 0
            ? `Your ${label} return and tax were due on ${due}`
            : `Send your ${label} return and pay by ${due}`,
      detail: check,
      action,
    },
  ];
}
