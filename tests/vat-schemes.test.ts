// How a company accounts for VAT besides cash accounting (docs/FORMULAS.md §22, "VAT returns" and "The
// Flat Rate Scheme"; analytics/vat-return.ts, shared/company-books.ts): standard accounting by tax point,
// the Flat Rate Scheme's boxes (VAT Notice 733; Notice 700/12 section 4.1), and a change of scheme part-way
// through a company's life, with nothing counted twice or missed. Every name and figure is invented; the
// worked figures of the notices are theirs.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CompanyVatResponse, VatBoxKey, VatReturnView } from '../src/shared/api';
import { companyLedger, type LedgerSource } from '../src/server/analytics/ledger';
import { companyVat, filedVatChanges, vatFigures, vatReturnCsv } from '../src/server/analytics/vat-return';
import { transactionId } from '../src/server/ids';
import { booksProblems, flatRateOn, flatRateSector, VAT_FLAT_RATE_SECTORS, vatCountedOn, vatSchemeOn, withVatSchemesKept } from '../src/shared/company-books';
import { codingProblems } from '../src/shared/ledger';
import { fromMinor, toMinor } from '../src/shared/money';
import { CompanyVatSchema, type Account, type BooksCoding, type Company, type Journal, type Transaction, type VatSchemeChange } from '../src/shared/schema';

const stamp = '2024-01-01T00:00:00+00:00';
const CO = 'example-kiln';
const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const ACCOUNTS = [acct('kiln-bank', 'Kiln Account', 'current', { companyId: CO, includeInNetWorth: false })];
let n = 0;
const bank = (date: string, amount: number, description: string, books?: Partial<BooksCoding>): Transaction => ({ id: transactionId('kiln-bank', date, amount, description, n++), accountId: 'kiln-bank', date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, ...(books ? { books: { setBy: 'user', ...books } } : {}) });
const std = (amount: number) => ({ amount, treatment: 'standard' as const });
const none = (treatment: 'zero' | 'exempt' | 'outside' | 'abroad') => ({ amount: 0, treatment });
const journal = (date: string, memo: string, lines: Journal['lines']): Journal => ({ id: `jnl_${(n++).toString(16).padStart(12, '0')}`, companyId: CO, date, memo, lines, createdBy: 'owner', createdAt: stamp, updatedAt: stamp });

type Vat = NonNullable<NonNullable<Company['books']>['vat']>;
/** Incorporated and registered for VAT on 1 April 2024, returns to March, June, September and December. */
const vatOf = (scheme: Vat['scheme'], schemeHistory?: VatSchemeChange[]): Vat => ({ registeredFrom: '2024-04-01', scheme, ...(schemeHistory ? { schemeHistory } : {}), schedule: [{ from: '2024-04-01', stagger: 'quarterly-1' }] });
const flat = (extra: Partial<VatSchemeChange> = {}, effectiveFrom = '2024-04-01'): VatSchemeChange => ({ effectiveFrom, scheme: 'flat-rate', flatRateSector: 'photography', ...extra });
function memory(rows: Transaction[], vat: Vat, journals: Journal[] = [], books: Partial<NonNullable<Company['books']>> = {}): LedgerSource {
  const company: Company = { id: CO, name: 'Example Kiln Ltd', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, books: { incorporatedOn: '2024-04-01', accountingReferenceDate: '03-31', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp, vat, ...books } };
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  return {
    balances: () => [],
    transactions: () => [],
    transaction: (id) => sorted.find((t) => t.id === id),
    account: (id) => ACCOUNTS.find((a) => a.id === id),
    company: (id) => (id === CO ? company : undefined),
    companyAccounts: () => ACCOUNTS,
    companyTransactions: () => sorted,
    companyJournals: () => journals,
    bookRules: () => [],
  };
}
const vatOn = (src: LedgerSource, today: string, period?: string): CompanyVatResponse => companyVat({ src, company: src.company(CO)!, today, period })!;
const retOf = (src: LedgerSource, period: string, today = '2026-03-01'): VatReturnView => vatOn(src, today, period).ret!;
/** The boxes by number: 1 to 5 in pounds, 6 to 9 whole pounds. */
const boxes = (r: VatReturnView) => Object.fromEntries(r.boxes.map((b) => [b.box, b.box <= 5 ? fromMinor(b.value) : b.value]));
const box = (r: VatReturnView, key: VatBoxKey) => r.boxes.find((b) => b.key === key)!;
/** Every box's working adds up to it. */
const addsUp = (r: VatReturnView) => r.boxes.filter((b) => b.lines.length).forEach((b) => expect(b.lines.reduce((s, l) => s + l.amount, 0), `box ${b.box}`).toBe(b.exact ?? b.value));

describe('the scheme in force', () => {
  it('is the one from registration until a change, each from its own day', () => {
    const vat = vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard' }, flat({}, '2025-07-01')]);
    expect(['2024-04-01', '2024-12-31', '2025-01-01', '2025-06-30', '2025-07-01'].map((d) => vatSchemeOn(vat, d).scheme)).toEqual(['cash', 'cash', 'standard', 'standard', 'flat-rate']);
  });
  it('reads books kept before the schemes were as cash accounting', () => {
    expect(CompanyVatSchema.parse({ registeredFrom: '2024-04-01', scheme: 'cash', schedule: [{ from: '2024-04-01', stagger: 'quarterly-1' }] })).toEqual(vatOf('cash'));
    for (const scheme of ['standard', 'flat-rate'] as const) expect(CompanyVatSchema.safeParse(vatOf(scheme)).success).toBe(true);
    expect(CompanyVatSchema.safeParse({ ...vatOf('cash'), scheme: 'accrual' }).error!.issues[0]!.message).toMatch(/is "standard"/);
  });
  it('is kept by a form that does not know of it, and taken as given by one that does', () => {
    const was = { vat: vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard' }]) };
    const setup = { incorporatedOn: '2024-04-01', periods: [], ctPeriods: [], vat: vatOf('cash') };
    expect(withVatSchemesKept(setup, was).vat).toEqual(was.vat);
    expect(withVatSchemesKept({ ...setup, vat: vatOf('cash', []) }, was).vat!.schemeHistory).toEqual([]);
    // A scheme other than cash from registration is kept too.
    expect(withVatSchemesKept(setup, { vat: vatOf('standard') }).vat!.scheme).toBe('standard');
  });

  const problems = (vat: Vat) => booksProblems({ incorporatedOn: '2024-04-01', periods: [], ctPeriods: [], vat });
  it('is checked: in order, from registration, a flat rate with a rate, cash accounting left between periods', () => {
    expect(problems(vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard' }, flat({}, '2025-04-01')]))).toEqual([]);
    expect(problems(vatOf('flat-rate', [flat()]))).toEqual([]);
    expect(problems(vatOf('flat-rate'))[0]).toMatch(/needs its sector or percentage/);
    expect(problems(vatOf('cash', [flat({ flatRateSector: undefined })]))[0]).toMatch(/give its flat rate sector/);
    expect(problems(vatOf('cash', [flat({ flatRateSector: 'juggling' })]))[0]).toMatch(/no flat rate sector "juggling"/);
    expect(problems(vatOf('cash', [flat({ limitedCostTrader: true, flatRatePercent: 11 })]))[0]).toMatch(/16.5% whatever its sector/);
    expect(problems(vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard', flatRateSector: 'photography' }]))[0]).toMatch(/only for that/);
    expect(problems(vatOf('cash', [{ effectiveFrom: '2025-04-01', scheme: 'standard' }, { effectiveFrom: '2025-01-01', scheme: 'cash' }]))[0]).toMatch(/in order of date/);
    expect(problems(vatOf('cash', [{ effectiveFrom: '2024-03-01', scheme: 'standard' }]))[0]).toMatch(/before registration/);
    expect(problems(vatOf('cash', [{ effectiveFrom: '2025-02-01', scheme: 'standard' }]))[0]).toMatch(/first day.*between periods/);
    // The Flat Rate Scheme may be left within a period (Notice 733 para 12.1).
    expect(problems(vatOf('flat-rate', [flat(), { effectiveFrom: '2025-02-10', scheme: 'standard' }]))).toEqual([]);
  });
});

describe('where a supply is counted', () => {
  const cashThenStandard = vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard' }]);
  const standardThenCash = vatOf('standard', [{ effectiveFrom: '2025-01-01', scheme: 'cash' }]);
  const on = (vat: Vat, taxPoint: string, paid: string) => {
    const r = vatCountedOn(vat, taxPoint, paid);
    return [r.day, r.scheme.scheme, Boolean(r.outstanding)];
  };
  it('is its payment under cash accounting, its tax point under standard accounting', () => {
    expect(on(vatOf('cash'), '2024-06-20', '2024-07-15')).toEqual(['2024-07-15', 'cash', false]);
    expect(on(vatOf('standard'), '2024-06-20', '2024-07-15')).toEqual(['2024-06-20', 'standard', false]);
  });
  it('on leaving cash accounting, what was not paid counts on its last day (Notice 731 para 6.4); after, by tax point', () => {
    expect(on(cashThenStandard, '2024-12-10', '2025-01-20')).toEqual(['2024-12-31', 'cash', true]);
    expect(on(cashThenStandard, '2024-12-10', '2024-12-20')).toEqual(['2024-12-20', 'cash', false]);
    expect(on(cashThenStandard, '2025-01-05', '2025-04-20')).toEqual(['2025-01-05', 'standard', false]);
    // Paid under cash accounting and invoiced after leaving it: it was counted when paid, once.
    expect(on(cashThenStandard, '2025-01-05', '2024-12-20')).toEqual(['2024-12-20', 'cash', false]);
  });
  it('on joining cash accounting, what was counted at its tax point is not counted again when paid (para 3.1)', () => {
    expect(on(standardThenCash, '2024-12-10', '2025-01-20')).toEqual(['2024-12-10', 'standard', false]);
    expect(on(standardThenCash, '2025-01-05', '2025-02-20')).toEqual(['2025-02-20', 'cash', false]);
  });
  it('between cash accounting and the Flat Rate Scheme’s cash turnover, on payment: at the flat rate if made under it (Notice 733 paras 9.3 and 9.6)', () => {
    const cashThenFlat = vatOf('cash', [flat({}, '2025-01-01')]);
    expect(on(cashThenFlat, '2024-12-10', '2025-01-20')).toEqual(['2025-01-20', 'flat-rate', false]);
    const flatThenCash = vatOf('flat-rate', [flat(), { effectiveFrom: '2025-01-01', scheme: 'cash' }]);
    expect(on(flatThenCash, '2024-12-10', '2025-01-20')).toEqual(['2025-01-20', 'flat-rate', false]);
    expect(on(flatThenCash, '2025-01-05', '2025-01-20')).toEqual(['2025-01-20', 'cash', false]);
    const flatThenStandard = vatOf('flat-rate', [flat(), { effectiveFrom: '2025-01-01', scheme: 'standard' }]);
    expect(on(flatThenStandard, '2024-12-10', '2025-01-20')).toEqual(['2024-12-31', 'flat-rate', true]);
  });
});

describe('standard accounting', () => {
  // Invoiced in the quarter to June and paid in the next; a bill the other way; one paid in its own quarter.
  const ROWS = [
    bank('2024-07-15', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200), invoicedOn: '2024-06-20' }),
    bank('2024-07-20', -240, 'EXAMPLE SUPPLIER LTD', { ledger: 'cost-of-sales', vat: std(-40), invoicedOn: '2024-06-25' }),
    bank('2024-08-01', 600, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(100) }),
  ];
  it('counts a sale and a purchase on the day they were invoiced, not when they were paid', () => {
    const src = memory(ROWS, vatOf('standard'));
    const june = retOf(src, '2024-06-30');
    expect(boxes(june)).toMatchObject({ 1: 200, 4: 40, 5: 160, 6: 1_000, 7: 200 });
    expect(box(june, 'vatDueSales').lines[0]).toMatchObject({ date: '2024-07-15', counted: 'tax-point' });
    expect(boxes(retOf(src, '2024-09-30'))).toMatchObject({ 1: 100, 4: 0, 6: 500, 7: 0 });
    addsUp(june);
    expect(june).toMatchObject({ scheme: 'standard', ready: true });
    expect(june.notes.join(' ')).toMatch(/tax point: the day it was invoiced, or paid if that came first/);
    // Nothing here is a reverse charge.
    expect(june.notes.join(' ')).not.toMatch(/reverse charge/);
    expect(vatReturnCsv({ name: 'Example Kiln Ltd' }, june, String)).toContain('Standard accounting');
  });
  it('is what cash accounting is not: the same rows on payment there', () => {
    const src = memory(ROWS, vatOf('cash'));
    expect(boxes(retOf(src, '2024-06-30'))).toMatchObject({ 1: 0, 4: 0, 6: 0, 7: 0 });
    expect(boxes(retOf(src, '2024-09-30'))).toMatchObject({ 1: 300, 4: 40, 6: 1_500, 7: 200 });
  });
  it('takes an invoice not yet paid from a journal on its day, and its payment, coded to the debtor, not again', () => {
    const raised = journal('2024-06-28', 'Invoice 7, not yet paid', [{ ledger: 'debtors:trade', amount: 1_440 }, { ledger: 'turnover', amount: -1_200, vat: { treatment: 'standard', side: 'output' } }, { ledger: 'vat', amount: -240, vat: { treatment: 'standard', side: 'output' } }]);
    const billed = journal('2024-06-29', 'Bill 3, not yet paid', [{ ledger: 'creditors:trade', amount: -120 }, { ledger: 'cost-of-sales', amount: 100, vat: { treatment: 'standard', side: 'input' } }, { ledger: 'vat', amount: 20, vat: { treatment: 'standard', side: 'input' } }]);
    const unpaid = memory([], vatOf('standard'), [raised, billed]);
    expect(boxes(retOf(unpaid, '2024-06-30', '2024-07-05'))).toMatchObject({ 1: 240, 4: 20, 6: 1_200, 7: 100 });
    const paid = memory([bank('2024-08-10', 1_440, 'EXAMPLE CLIENT LTD', { ledger: 'debtors:trade' }), bank('2024-08-11', -120, 'EXAMPLE SUPPLIER LTD', { ledger: 'creditors:trade' })], vatOf('standard'), [raised, billed]);
    expect(boxes(retOf(paid, '2024-06-30'))).toMatchObject({ 1: 240, 4: 20 });
    expect(boxes(retOf(paid, '2024-09-30'))).toMatchObject({ 1: 0, 4: 0, 6: 0, 7: 0 });
  });
  it('counts a payment made before the invoice on the day it was made, its tax point (VATA 1994 s6(4)), and says so there', () => {
    // A deposit on 20 June, invoiced on 5 July: June's, never a quarter late.
    const src = memory([bank('2024-06-20', 1_200, 'EXAMPLE CLIENT LTD DEPOSIT', { ledger: 'turnover', vat: std(200), invoicedOn: '2024-07-05' }), bank('2024-06-21', -600, 'EXAMPLE SUPPLIER LTD', { ledger: 'cost-of-sales', vat: std(-100), invoicedOn: '2024-07-06' })], vatOf('standard'));
    const june = retOf(src, '2024-06-30');
    expect(boxes(june)).toMatchObject({ 1: 200, 4: 100, 6: 1_000, 7: 500 });
    expect(june.notes.join(' ')).toMatch(/A payment received before the invoice.*tax point.*s6\(4\)/);
    expect(june.notes.join(' ')).toMatch(/Reclaim the VAT here only if the company holds the VAT invoice.*reg 29\(2\)/);
    expect(boxes(retOf(src, '2024-09-30'))).toMatchObject({ 1: 0, 4: 0, 6: 0, 7: 0 });
    // Invoiced later in the same quarter, there is nothing to say; and it is never counted on the later day.
    const same = retOf(memory([bank('2024-06-01', 1_200, 'EXAMPLE CLIENT LTD DEPOSIT', { ledger: 'turnover', vat: std(200), invoicedOn: '2024-06-15' })], vatOf('standard')), '2024-06-30');
    expect(same.notes.join(' ')).not.toMatch(/before the invoice/);
    expect(vatCountedOn(vatOf('standard'), '2024-07-05', '2024-06-20').day).toBe('2024-06-20');
  });
  it('leaves a reverse charge on its own tax point, and says nothing of the cash accounting limit', () => {
    const src = memory([bank('2024-08-03', -36, 'EXAMPLE CLOUD INC', { ledger: 'software-hosting', vat: { amount: -7.2, treatment: 'reverse-charge' }, covers: { from: '2024-06-01', to: '2024-06-30' } }), bank('2024-08-04', 1_980_000, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(330_000) })], vatOf('standard'));
    expect(boxes(retOf(src, '2024-06-30'))).toMatchObject({ 1: 7.2, 4: 7.2, 6: 36, 7: 36 });
    expect(retOf(src, '2024-09-30').checks).toEqual([]);
    expect(retOf(memory([bank('2024-08-04', 1_980_000, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(330_000) })], vatOf('cash')), '2024-09-30').checks).toEqual([expect.objectContaining({ kind: 'cash-limit' })]);
  });
  it('takes the day it was invoiced on a coding with no period it covers, and spreads nothing', () => {
    expect(codingProblems(-10, { ledger: 'travel', invoicedOn: '2024-06-01' }, 'company')).toEqual([]);
    const { postings } = companyLedger(memory(ROWS, vatOf('standard')), CO);
    expect(postings.filter((p) => p.source.kind === 'deferral')).toEqual([]);
  });
});

describe('an invoice paid in a later accounting period than it was raised in', () => {
  // The year ends on 31 March 2025.
  const src = memory([bank('2025-04-20', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200), invoicedOn: '2025-03-10' }), bank('2025-05-01', -240, 'EXAMPLE SUPPLIER LTD', { ledger: 'cost-of-sales', vat: std(-40), invoicedOn: '2025-03-12' })], vatOf('standard'));
  const { postings, checks } = companyLedger(src, CO);
  const at = (d: string) => {
    const m: Record<string, number> = {};
    for (const p of postings) if (p.date <= d) m[p.ledger] = (m[p.ledger] ?? 0) + p.amount;
    return Object.fromEntries(Object.entries(m).filter(([, v]) => v));
  };
  it('is that period’s sale or cost, with a trade debtor or creditor for all of it, VAT included', () => {
    expect(at('2025-03-31')).toEqual({ turnover: -100_000, vat: -16_000, 'debtors:trade': 120_000, 'cost-of-sales': 20_000, 'creditors:trade': -24_000 });
    // So the VAT owed at the year's end is what the return to then declares.
    expect(boxes(retOf(src, '2025-03-31'))).toMatchObject({ 1: 200, 4: 40, 5: 160 });
    // Turned round the next day, and settled by the payment: counted once.
    expect(at('2025-05-01')).toMatchObject({ turnover: -100_000, 'cost-of-sales': 20_000, vat: -16_000 });
    expect(at('2025-05-01')['debtors:trade']).toBeUndefined();
    expect(checks).toEqual([]);
  });
});

describe('the Flat Rate Scheme’s percentage', () => {
  it('is the sector’s, as GOV.UK gives it', () => {
    const on = (id: string, d = '2026-01-01') => flatRateOn(flat({ flatRateSector: id }), '2020-01-01', d)!.hundredths / 100;
    expect(['it-consultancy', 'management-consultancy', 'accountancy', 'advertising', 'architecture-engineering', 'photography', 'computer-repair', 'other-activity', 'business-services', 'legal'].map((id) => on(id))).toEqual([14.5, 14, 14.5, 11, 14.5, 11, 10.5, 12, 12, 14.5]);
    expect(VAT_FLAT_RATE_SECTORS).toHaveLength(54);
    expect(new Set(VAT_FLAT_RATE_SECTORS.map((s) => s.id)).size).toBe(54);
    // Hospitality's while its VAT rate was cut.
    expect(['2020-07-14', '2020-07-15', '2021-10-01', '2022-04-01'].map((d) => on('catering', d))).toEqual([12.5, 4.5, 8.5, 12.5]);
    expect(['2020-07-15', '2021-10-01', '2022-04-01'].map((d) => on('hotel', d))).toEqual([0, 5.5, 10.5]);
    expect(['2020-07-15', '2021-10-01', '2022-04-01'].map((d) => on('pub', d))).toEqual([1, 4, 6.5]);
    expect(flatRateSector('photography')!.label).toBe('Photography');
  });
  it('is 16.5% for a limited cost business, and 1 point less until the day before the first anniversary of registering (Notice 733 para 4.7)', () => {
    // The notice's example 1: registered on 1 April 2017, 15.5% to 31 March 2018.
    const lct = flat({ limitedCostTrader: true, firstYearDiscount: true }, '2017-04-01');
    expect(flatRateOn(lct, '2017-04-01', '2018-03-31')).toMatchObject({ hundredths: 1_550, base: 1_650, discount: 100, from: 'limited-cost' });
    expect(flatRateOn(lct, '2017-04-01', '2018-04-01')).toMatchObject({ hundredths: 1_650, discount: 0 });
    expect(flatRateOn(flat({ firstYearDiscount: false }), '2024-04-01', '2024-05-01')!.discount).toBe(0);
    // A percentage given is used over the sector's.
    expect(flatRateOn(flat({ flatRatePercent: 13.25 }), '2024-04-01', '2024-05-01')).toMatchObject({ hundredths: 1_325, from: 'percent' });
    expect(flatRateOn({ effectiveFrom: '2024-04-01', scheme: 'flat-rate' }, '2024-04-01', '2024-05-01')).toBeUndefined();
  });
});

describe('a return under the Flat Rate Scheme', () => {
  const photographer = vatOf('flat-rate', [flat()]);
  it('charges the percentage on turnover with its VAT: GOV.UK’s photographer, 11% of £1,200 is £132', () => {
    const r = retOf(memory([bank('2024-05-10', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) })], photographer), '2024-06-30');
    // Box 6 is the turnover VAT included, not the £1,000 before it.
    expect(boxes(r)).toEqual({ 1: 132, 2: 0, 3: 132, 4: 0, 5: 132, 6: 1_200, 7: 0, 8: 0, 9: 0 });
    expect(r).toMatchObject({ scheme: 'flat-rate', ready: true, direction: 'pay' });
    expect(r.flatRate).toMatchObject({ turnover: 120_000, vat: 13_200, segments: [{ percent: 11, sector: 'Photography', turnover: 120_000, vat: 13_200 }], problems: [] });
    addsUp(r);
  });
  it('takes in zero-rated, reduced and exempt sales, and leaves out bank interest and what is outside the scope (paras 6.2–6.3)', () => {
    const r = retOf(
      memory(
        [
          bank('2024-05-01', 600, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(100) }),
          bank('2024-05-02', 210, 'EXAMPLE CLIENT TWO', { ledger: 'turnover', vat: { amount: 10, treatment: 'reduced' } }),
          bank('2024-05-03', 90, 'EXAMPLE BOOK BUYER', { ledger: 'turnover', vat: none('zero') }),
          bank('2024-05-04', 100, 'EXAMPLE ROOM RENT', { ledger: 'turnover', vat: none('exempt') }),
          bank('2024-05-05', 3.21, 'INTEREST', { ledger: 'interest-receivable', vat: none('exempt') }),
          bank('2024-05-06', 50, 'EXAMPLE COMPENSATION', { ledger: 'disposals', vat: none('outside') }),
          bank('2024-05-07', -120, 'EXAMPLE CLIENT LTD REFUND', { ledger: 'turnover', vat: std(-20) }),
        ],
        photographer,
      ),
      '2024-06-30',
    );
    // 600 + 210 + 90 + 100 − 120 = £880, at 11%.
    expect(boxes(r)).toMatchObject({ 1: 96.8, 4: 0, 6: 880, 7: 0 });
    expect(r.leftOut.map((l) => [l.ledger, l.reason])).toEqual([['interest-receivable', 'not-a-supply'], ['disposals', 'outside']]);
    addsUp(r);
  });
  it('puts a sale supplied abroad in box 6 at no flat rate, and says so', () => {
    const r = retOf(memory([bank('2024-05-01', 600, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(100) }), bank('2024-05-02', 500, 'EXAMPLE OVERSEAS INC', { ledger: 'turnover', vat: none('abroad') })], photographer), '2024-06-30');
    expect(boxes(r)).toMatchObject({ 1: 66, 6: 1_100 });
    expect(r.flatRate!.warnings.join(' ')).toMatch(/outside the UK are left out/);
  });
  it('accounts for a reverse charge outside the scheme: boxes 1, 4, 6 and 7 as ever (para 6.4)', () => {
    const r = retOf(memory([bank('2024-05-01', 600, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(100) }), bank('2024-05-03', -36, 'EXAMPLE CLOUD INC', { ledger: 'software-hosting', vat: { amount: -7.2, treatment: 'reverse-charge' }, covers: { from: '2024-05-01', to: '2024-05-31' } })], photographer), '2024-06-30');
    expect(boxes(r)).toMatchObject({ 1: 73.2, 4: 7.2, 5: 66, 6: 636, 7: 36 });
    expect(r.flatRate!.turnover).toBe(60_000);
    addsUp(r);
  });

  const computer = (gross: number, vat: number, extra: Partial<BooksCoding> = {}) => bank('2024-05-12', -gross, 'EXAMPLE COMPUTERS LTD', { ledger: 'fixed-assets:computer:cost', vat: std(-vat), asset: { class: 'computer', months: 36 }, ...extra });
  it('reclaims the VAT on one purchase of capital goods of £2,000 or more, VAT included, and on none for less (para 15.2)', () => {
    const at = retOf(memory([computer(2_000, 333.33)], photographer), '2024-06-30');
    expect(boxes(at)).toMatchObject({ 1: 0, 4: 333.33, 5: 333.33, 7: 1_666 });
    expect(at.direction).toBe('reclaim');
    expect(at.flatRate!.capitalGoods).toEqual([expect.objectContaining({ gross: 200_000, vat: 33_333, reclaimed: true })]);
    const under = retOf(memory([computer(1_999.99, 333.33)], photographer), '2024-06-30');
    expect(boxes(under)).toMatchObject({ 4: 0, 7: 0 });
    expect(under.flatRate).toMatchObject({ notReclaimed: 33_333, capitalGoods: [{ gross: 199_999, reclaimed: false }] });
    // The £2,000 is with VAT: £1,900 before it is £2,280 with it.
    expect(boxes(retOf(memory([computer(2_280, 380)], photographer), '2024-06-30'))).toMatchObject({ 4: 380, 7: 1_900 });
  });
  it('takes a package bought together as one purchase, two bought apart as two, and services as none (paras 15.3–15.4)', () => {
    const line = (amount: number, vat: number) => ({ ledger: 'fixed-assets:computer:cost', amount: -amount, vat: std(-vat), asset: { class: 'computer' as const, months: 36 } });
    const together = retOf(memory([bank('2024-05-12', -2_160, 'EXAMPLE COMPUTERS LTD', { lines: [line(1_440, 240), line(720, 120)] })], photographer), '2024-06-30');
    expect(boxes(together)).toMatchObject({ 4: 360, 7: 1_800 });
    expect(together.flatRate!.capitalGoods).toHaveLength(1);
    const apart = retOf(memory([computer(1_440, 240), computer(720, 120)], photographer), '2024-06-30');
    expect(boxes(apart)).toMatchObject({ 4: 0, 7: 0 });
    const service = retOf(memory([bank('2024-05-12', -6_000, 'EXAMPLE BUILDERS LTD', { ledger: 'professional-fees', vat: std(-1_000) })], photographer), '2024-06-30');
    expect(boxes(service)).toMatchObject({ 4: 0, 7: 0 });
    expect(service.flatRate).toMatchObject({ notReclaimed: 100_000, capitalGoods: [] });
    // Goods used up are not capital goods, whatever they cost.
    expect(boxes(retOf(memory([bank('2024-05-12', -6_000, 'EXAMPLE CLAY LTD', { ledger: 'cost-of-sales', vat: std(-1_000) })], photographer), '2024-06-30'))).toMatchObject({ 4: 0, 7: 0 });
  });
  it('charges VAT in full on capital goods sold whose VAT was reclaimed, and the flat rate on those whose was not (para 15.9)', () => {
    const sold = bank('2025-02-03', 600, 'EXAMPLE BUYER', { ledger: 'disposals', vat: std(100) });
    const reclaimed = retOf(memory([computer(6_000, 1_000, { asset: { class: 'computer', months: 36, disposedOn: '2025-02-03' } }), sold], photographer), '2025-03-31');
    expect(boxes(reclaimed)).toMatchObject({ 1: 100, 6: 500 });
    expect(reclaimed.flatRate).toMatchObject({ outside: { vat: 10_000, value: 50_000 }, turnover: 0 });
    const not = retOf(memory([computer(1_200, 200, { asset: { class: 'computer', months: 36, disposedOn: '2025-02-03' } }), sold], photographer), '2025-03-31');
    expect(boxes(not)).toMatchObject({ 1: 66, 6: 600 });
    // With no asset seen to leave, in full, and it says why.
    const unknown = retOf(memory([sold], photographer), '2025-03-31');
    expect(boxes(unknown)).toMatchObject({ 1: 100, 6: 500 });
    expect(unknown.flatRate!.warnings.join(' ')).toMatch(/no asset on the register is marked/);
  });
  it('reclaims VAT from before registration in the first return as ever (para 7.6)', () => {
    const src = memory([bank('2024-03-10', -240, 'EXAMPLE CAMERAS LTD', { ledger: 'small-equipment', vat: { ...std(-40), claim: 'reg111' } })], photographer, [], { incorporatedOn: '2024-01-01' });
    expect(boxes(retOf(src, '2024-06-30'))).toMatchObject({ 1: 0, 4: 40, 7: 200 });
  });
  it('works out a period at two rates in two parts (para 4.12): the first-year reduction ending within it', () => {
    const vat: Vat = { registeredFrom: '2024-05-15', scheme: 'flat-rate', schemeHistory: [flat({ firstYearDiscount: true }, '2024-05-15')], schedule: [{ from: '2024-05-15', stagger: 'quarterly-1' }] };
    const r = retOf(memory([bank('2025-05-14', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) }), bank('2025-05-15', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) })], vat), '2025-06-30');
    expect(r.flatRate!.segments.map((s) => [s.percent, s.discount, s.vat])).toEqual([[10, 1, 12_000], [11, 0, 13_200]]);
    expect(boxes(r)).toMatchObject({ 1: 252, 6: 2_400 });
    addsUp(r);
  });
  it('counts turnover by payment, or by tax point under the basic method (sections 8 and 9)', () => {
    const rows = [bank('2024-07-15', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200), invoicedOn: '2024-06-20' })];
    expect(boxes(retOf(memory(rows, photographer), '2024-06-30'))).toMatchObject({ 1: 0 });
    expect(boxes(retOf(memory(rows, vatOf('flat-rate', [flat({ turnoverMethod: 'basic' })])), '2024-06-30'))).toMatchObject({ 1: 132, 6: 1_200 });
  });
  it('is not ready with no percentage, and says what to give', () => {
    const r = retOf(memory([bank('2024-05-10', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) })], vatOf('flat-rate')), '2024-06-30');
    expect(r.ready).toBe(false);
    expect(r.period.status).toBe('not-ready');
    expect(r.notes.join(' ')).toMatch(/has no percentage/);
    expect(boxes(r)).toMatchObject({ 1: 0 });
  });

  it('warns that it may be a limited cost business: under 2% of turnover, or under the quarter’s £250 (para 4.4’s three examples)', () => {
    const quarter = (turnover: number, goods: number, extra: Partial<VatSchemeChange> = {}) =>
      retOf(memory([bank('2024-05-10', turnover, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(Math.round((turnover * 100) / 6) / 100) }), bank('2024-05-11', -goods, 'EXAMPLE STATIONERS', { ledger: 'office-costs', vat: std(-Math.round((goods * 100) / 6) / 100) })], vatOf('flat-rate', [flat(extra)])), '2024-06-30').flatRate!;
    expect(quarter(10_000, 260).limitedCost).toEqual({ goods: 26_000, percentOfTurnover: 20_000, share: 25_000, below: false, flagged: false });
    expect(quarter(20_000, 325).limitedCost).toMatchObject({ below: true, percentOfTurnover: 40_000 });
    expect(quarter(10_000, 225).limitedCost).toMatchObject({ below: true });
    expect(quarter(10_000, 225).warnings.join(' ')).toMatch(/may be a limited cost business, which pays 16.5%/);
    expect(quarter(10_000, 260).warnings.join(' ')).not.toMatch(/limited cost/);
    // Set as one, it is not told again; one that passes the test is asked about.
    const set = quarter(10_000, 225, { limitedCostTrader: true });
    expect(set).toMatchObject({ vat: 165_000, limitedCost: { flagged: true } });
    expect(set.warnings.join(' ')).not.toMatch(/may be a limited cost/);
    expect(quarter(10_000, 260, { limitedCostTrader: true }).warnings.join(' ')).toMatch(/enough to pass the test/);
  });
  it('warns over £230,000 of income in a year, VAT included, sales of capital assets left out (para 12.2)', () => {
    const exit = (amount: number, extra: Transaction[] = []) => retOf(memory([bank('2024-05-10', amount, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(Math.round((amount * 100) / 6) / 100) }), ...extra], photographer), '2025-03-31').flatRate!;
    expect(exit(230_000).exit).toEqual({ income: 23_000_000, limit: 230_000, over: false });
    expect(exit(230_000, [bank('2024-06-01', 6_000, 'EXAMPLE BUYER', { ledger: 'disposals', vat: std(1_000) })]).exit.over).toBe(false);
    const over = exit(230_000.01);
    expect(over.exit.over).toBe(true);
    expect(over.warnings.join(' ')).toMatch(/must leave the Flat Rate Scheme/);
  });
  it('gives the journal that takes the scheme’s gain off the VAT owed, and knows when it is posted', () => {
    const rows = [bank('2024-05-10', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) }), bank('2024-05-11', -60, 'EXAMPLE STATIONERS', { ledger: 'office-costs', vat: std(-10) })];
    const f = retOf(memory(rows, photographer), '2024-06-30').flatRate!;
    // The books hold £190 of VAT; £132 is declared.
    expect(f).toMatchObject({ difference: 5_800, journal: { date: '2024-06-30', lines: [{ ledger: 'vat', amount: 58 }, { ledger: 'turnover', amount: -58 }] } });
    const posted = memory(rows, photographer, [journal(f.journal!.date, f.journal!.memo, f.journal!.lines)]);
    expect(retOf(posted, '2024-06-30').flatRate!.journalPosted).toBe(true);
    expect(boxes(retOf(posted, '2024-06-30'))).toMatchObject({ 1: 132, 6: 1_200 });
    const owed = companyLedger(posted, CO).postings.filter((p) => p.ledger === 'vat').reduce((s, p) => s - p.amount, 0);
    expect(owed).toBe(13_200);
  });
});

describe('a company that changes scheme', () => {
  const rows = [
    bank('2024-11-20', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200) }),
    // Invoiced under cash accounting, paid after it was left.
    bank('2025-01-20', 600, 'EXAMPLE CLIENT TWO', { ledger: 'turnover', vat: std(100), invoicedOn: '2024-12-10' }),
    bank('2025-02-20', 2_400, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(400) }),
  ];
  const cash = memory(rows.slice(0, 1), vatOf('cash'));
  const moved = memory(rows, vatOf('cash', [{ effectiveFrom: '2025-01-01', scheme: 'standard' }, flat({}, '2025-07-01')]));
  it('leaves the returns before the change as they were, but for what was outstanding, which the last of them takes', () => {
    expect(boxes(retOf(cash, '2024-12-31'))).toMatchObject({ 1: 200, 6: 1_000 });
    const last = retOf(moved, '2024-12-31');
    expect(boxes(last)).toMatchObject({ 1: 300, 6: 1_500 });
    expect(last).toMatchObject({ scheme: 'cash' });
    expect(last.notes.join(' ')).toMatch(/A supply not paid when the company stopped counting VAT by payments/);
    expect(boxes(retOf(moved, '2025-03-31'))).toMatchObject({ 1: 400, 6: 2_000 });
  });
  it('says each scheme used and the one in force now', () => {
    expect(vatOn(moved, '2025-08-01').registration).toMatchObject({ scheme: 'flat-rate', schemes: [{ from: '2024-04-01', scheme: 'cash' }, { from: '2025-01-01', scheme: 'standard' }, { from: '2025-07-01', scheme: 'flat-rate' }] });
  });

  it('as a property: whatever the schemes, every sale’s VAT is in exactly one return, and nothing else is', () => {
    const quarterStarts = ['2024-07-01', '2024-10-01', '2025-01-01', '2025-04-01', '2025-07-01'];
    const change = fc.record({ q: fc.nat(quarterStarts.length - 1), scheme: fc.constantFrom('cash' as const, 'standard' as const) });
    const sale = fc.record({ invoiced: fc.integer({ min: 0, max: 450 }), later: fc.integer({ min: 0, max: 120 }), pence: fc.integer({ min: 100, max: 500_000 }) });
    const dayAt = (k: number) => new Date(Date.UTC(2024, 3, 1) + k * 86_400_000).toISOString().slice(0, 10);
    fc.assert(
      fc.property(fc.constantFrom('cash' as const, 'standard' as const), fc.array(change, { maxLength: 3 }), fc.array(sale, { minLength: 1, maxLength: 12 }), (first, changes, sales) => {
        const history = [...new Map(changes.map((c) => [quarterStarts[c.q]!, c.scheme])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([effectiveFrom, scheme]) => ({ effectiveFrom, scheme }));
        const list = sales.map((s) => bank(dayAt(s.invoiced + s.later), fromMinor(s.pence), 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(Math.max(0.01, Math.round(s.pence / 6) / 100)), invoicedOn: dayAt(s.invoiced) }));
        const v = vatOn(memory(list, vatOf(first, history)), '2025-12-31');
        const declared = v.periods.reduce((s, p) => s + retOf(memory(list, vatOf(first, history)), p.end, '2025-12-31').boxes[0]!.value, 0);
        expect(declared).toBe(list.reduce((s, t) => s + toMinor(t.books!.vat!.amount), 0));
      }),
      { numRuns: 40 },
    );
  });
});

describe('a VAT return filed', () => {
  const rows = [bank('2024-05-10', 1_200, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(200), invoicedOn: '2024-05-01' }), bank('2024-07-10', 2_400, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(400), invoicedOn: '2024-06-15' })];
  const cash = memory(rows, vatOf('cash'));
  const filings = ['2024-06-30', '2024-09-30'].map((periodEnd, i) => ({ id: `fil_${String(i).padStart(12, '0')}`, kind: 'vat' as const, periodEnd, filedOn: '2024-11-01', addedBy: 'owner' as const, figures: vatFigures(retOf(cash, periodEnd).boxes) }));
  const src = memory(rows, vatOf('cash'), [], { filings });
  const change = (vat: Vat | undefined, more: Partial<NonNullable<Company['books']>> = {}) => {
    const now = src.company(CO)!;
    const { vat: _v, ...rest } = now.books!;
    return filedVatChanges(src, now, { ...now, books: { ...rest, ...more, ...(vat ? { vat } : {}) } }, '2025-06-01');
  };
  it('is moved by a scheme set back over it, each named with what would change', () => {
    const back = change(vatOf('cash', [flat()]));
    expect(back.map((c) => [c.periodEnd, c.scheme])).toEqual([['2024-06-30', { before: 'cash', after: 'flat-rate' }], ['2024-09-30', { before: 'cash', after: 'flat-rate' }]]);
    expect(back[0]!.boxes!.find((b) => b.box === 1)).toEqual({ box: 1, before: 20_000, after: 13_200 });
    expect(change(vatOf('standard'))).toHaveLength(2);
    // A period that is no longer one of its own, and no VAT at all.
    const gone = [{ periodEnd: '2024-06-30', gone: true }, { periodEnd: '2024-09-30', gone: true }];
    expect(change({ ...vatOf('cash'), registeredFrom: '2024-06-01', schedule: [{ from: '2024-06-01', stagger: 'quarterly-1' }] })[0]).toEqual(gone[0]);
    expect(change(undefined)).toEqual(gone);
  });
  it('is not by a change from after it, nor by one that says nothing of VAT', () => {
    expect(change(vatOf('cash', [flat({}, '2024-10-01')]))).toEqual([]);
    expect(change(vatOf('cash'), { tradeStartedOn: '2024-04-01' })).toEqual([]);
    // Moving to standard accounting brings what was outstanding into the last return before: filed, it would move.
    const owed = memory([...rows, bank('2024-10-20', 600, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(100), invoicedOn: '2024-09-10' })], vatOf('cash'), [], { filings });
    const now = owed.company(CO)!;
    expect(filedVatChanges(owed, now, { ...now, books: { ...now.books!, vat: vatOf('cash', [{ effectiveFrom: '2024-10-01', scheme: 'standard' }]) } }, '2025-06-01')).toEqual([{ periodEnd: '2024-09-30', boxes: [{ box: 1, before: 40_000, after: 50_000 }, { box: 3, before: 40_000, after: 50_000 }, { box: 5, before: 40_000, after: 50_000 }, { box: 6, before: 2_000, after: 2_500 }] }]);
  });
});

describe('joining the Flat Rate Scheme', () => {
  const big = [bank('2024-05-10', 180_001.2, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(30_000.2) })];
  const warned = (rows: Transaction[], vat: Vat, period = '2025-03-31') => retOf(memory(rows, vat), period).flatRate!;
  it('says when turnover in the year before was over £150,000, VAT left out (paras 2.5 and 3.1): only then, and only in the return it joined in', () => {
    const vat = vatOf('standard', [flat({}, '2025-01-01')]);
    const f = warned(big, vat);
    expect(f.joined).toEqual([{ on: '2025-01-01', turnover: 15_000_100, limit: 150_000, over: true }]);
    expect(f.warnings[0]).toMatch(/£150,001\.00.*£150,000 or less in the next year/);
    expect(warned(big, vat, '2025-06-30').warnings.join(' ')).not.toMatch(/may join only/);
    // £180,000 with its VAT is £150,000 without: it may join.
    const just = warned([bank('2024-05-10', 180_000, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(30_000) })], vat);
    expect(just.joined[0]).toMatchObject({ turnover: 15_000_000, over: false });
    expect(just.warnings.join(' ')).not.toMatch(/may join only/);
    // A change of rate within the scheme is no joining.
    expect(warned(big, vatOf('flat-rate', [flat({}, '2024-04-01'), flat({ flatRateSector: 'printing' }, '2025-01-01')])).joined).toEqual([]);
  });
  it('from cash accounting, says what VAT on purchases invoiced before and paid since is not reclaimed', () => {
    const paidAfter = [bank('2025-01-20', -600, 'EXAMPLE SUPPLIER LTD', { ledger: 'professional-fees', vat: std(-100), invoicedOn: '2024-12-10' }), bank('2025-01-21', -240, 'EXAMPLE SUPPLIER LTD', { ledger: 'professional-fees', vat: std(-40), invoicedOn: '2025-01-05' })];
    const f = warned(paidAfter, vatOf('cash', [flat({}, '2025-01-01')]));
    expect(f.warnings.join(' ')).toMatch(/VAT of £100\.00 on purchases invoiced under cash accounting.*not reclaimed.*para/);
    expect(f.notReclaimed).toBe(14_000);
    // From standard accounting it was reclaimed on the invoice: nothing to say.
    expect(warned(paidAfter, vatOf('standard', [flat({}, '2025-01-01')])).warnings.join(' ')).not.toMatch(/invoiced under cash accounting/);
  });
  it('leaves the journal of its own gain out of every test of turnover', () => {
    const rows = [bank('2024-05-10', 229_900, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(38_316.67) })];
    const before = vatOn(memory(rows, vatOf('flat-rate', [flat()])), '2024-12-01', '2024-06-30');
    const gain = before.ret!.flatRate!.journal!;
    const after = vatOn(memory(rows, vatOf('flat-rate', [flat()]), [journal(gain.date, gain.memo, gain.lines)]), '2024-12-01', '2024-06-30');
    expect(after.ret!.flatRate).toMatchObject({ exit: { income: 22_990_000, over: false }, journalPosted: true, difference: before.ret!.flatRate!.difference });
    expect(after.ret!.leftOut).toEqual([]);
    expect(after.threshold).toEqual(before.threshold);
    // A sale in a journal with no VAT said is still a sale left out, and listed.
    expect(vatOn(memory(rows, vatOf('flat-rate', [flat()]), [journal('2024-06-01', 'A sale owed', [{ ledger: 'debtors:trade', amount: 100 }, { ledger: 'turnover', amount: -100 }])]), '2024-12-01', '2024-06-30').ret!.leftOut).toHaveLength(1);
  });
});

describe('the 12 months to 28 February, the year after a leap year', () => {
  /** Returns to February, May, August and November, from 1 March 2023. */
  const february = (scheme: Vat['scheme'], schemeHistory?: VatSchemeChange[]): Vat => ({ registeredFrom: '2023-03-01', scheme, ...(schemeHistory ? { schemeHistory } : {}), schedule: [{ from: '2023-03-01', stagger: 'quarterly-3' }] });
  const sale = (date: string, net: number) => bank(date, net * 1.2, 'EXAMPLE CLIENT LTD', { ledger: 'turnover', vat: std(net * 0.2) });
  // One on the last day of the February before, and one in the year itself.
  const books = (vat: Vat, net: number) => memory([sale('2024-02-29', net), sale('2025-01-15', net)], vat, [], { incorporatedOn: '2023-03-01', accountingReferenceDate: '02-28' });

  it('begin on 1 March: 29 February is in the year before', () => {
    const { threshold } = vatOn(books(february('cash'), 60_000), '2025-02-28');
    expect(threshold).toMatchObject({ from: '2024-03-01', to: '2025-02-28', taxable: 6_000_000 });
    // The same months, counted by whole months.
    expect(vatOn(books(february('cash'), 60_000), '2025-03-10').threshold.months.at(-1)).toMatchObject({ end: '2025-02-28', taxable: 6_000_000 });
  });

  it('do not end cash accounting for sales of two years, nor hold back the returns after it', () => {
    const src = books(february('cash'), 1_000_000);
    for (const period of ['2025-02-28', '2025-05-31']) expect(retOf(src, period).checks, period).toEqual([]);
  });

  it('do not ask a company to leave the Flat Rate Scheme for them', () => {
    const exit = retOf(books(february('flat-rate', [flat({}, '2023-03-01')]), 100_000), '2025-02-28').flatRate!.exit;
    expect(exit).toMatchObject({ income: 12_000_000, over: false });
  });

  it('still take in 29 February when they end on it', () => {
    expect(vatOn(books(february('cash'), 60_000), '2024-02-29').threshold).toMatchObject({ from: '2023-03-01', taxable: 6_000_000 });
  });
});
