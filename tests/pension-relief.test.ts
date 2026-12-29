// Relief at source and the tax year it is for (docs/FORMULAS.md §11, "Relief at source"): a provider adds
// it weeks after the payment, so it can arrive in the next tax year. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances, pensionTotals, reliefAtSource } from '../src/server/analytics/allowances';
import { Store } from '../src/server/store';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { taxYear } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = '2026-12-20';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const tx = (date: string, amount: number, category: string, accountId = 'sipp'): Transaction => ({ id: `tx_${hex()}`, accountId, date, amount, currency: 'GBP', description: 'PAYMENT', category, source: {} });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-relief-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('sipp', 'sipp')]);
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const gross = (startYear: number) => reliefAtSource(store, taxYear(startYear)).personalGross;
const pension = (year: string, flexiblyAccessedOn?: string) => allowances(store, year, NOW, undefined, { flexiblyAccessedOn }).pension;

describe('relief at source', () => {
  it('counts in the tax year of the payment it is for, when it arrives after 5 April', async () => {
    // £8,000 in June has its £2,000 in August; £16,000 in March has its £4,000 in May, the next tax year.
    await store.addTransactions([tx('2025-06-10', 8000, 'contribution'), tx('2025-08-20', 2000, 'tax-relief'), tx('2026-03-20', 16_000, 'contribution'), tx('2026-05-22', 4000, 'tax-relief')], 'test');
    expect(gross(2025)).toBe(30_000);
    expect(gross(2026)).toBe(0);
    expect(pension('2025/26')).toMatchObject({ personal: 24_000, relief: 6000, total: 30_000 });
    expect(pension('2026/27')).toMatchObject({ relief: 0, total: 0, annualAllowance: 60_000 });
  });

  it('is estimated for a payment it has not reached yet, though earlier ones have theirs', async () => {
    await store.addTransactions([tx('2026-06-10', 8000, 'contribution'), tx('2026-08-20', 2000, 'tax-relief'), tx('2026-12-10', 4000, 'contribution')], 'test');
    expect(gross(2026)).toBe(15_000);
    const p = pension('2026/27');
    expect(p).toMatchObject({ personal: 12_000, relief: 2000, total: 15_000 });
    expect(p.notes.join(' ')).toContain('no tax relief is recorded yet on £4,000.00 of what you paid in');
  });

  it('a penny of rounding never moves money to another year', async () => {
    await store.addTransactions([tx('2026-03-01', 33.33, 'contribution'), tx('2026-04-05', 33.33, 'contribution'), tx('2026-05-01', 8.32, 'tax-relief'), tx('2026-05-20', 8.34, 'tax-relief'), tx('2026-06-01', 80, 'contribution'), tx('2026-07-01', 20, 'tax-relief')], 'test');
    expect(gross(2025)).toBe(83.32);
    expect(gross(2026)).toBe(100);
  });

  it('that no payment before it earned counts for the year it is dated in', async () => {
    await store.addTransactions([tx('2026-04-20', 200, 'tax-relief'), tx('2026-06-01', 800, 'contribution'), tx('2026-07-20', 200, 'tax-relief')], 'test');
    expect(gross(2026)).toBe(1200);
  });

  it('on a payment before flexible income is taken is not money paid in after it', async () => {
    await store.addTransactions([tx('2026-05-01', 8000, 'contribution'), tx('2026-07-10', 2000, 'tax-relief'), tx('2026-08-01', 800, 'contribution'), tx('2026-10-01', 200, 'tax-relief')], 'test');
    // £10,000 with its relief before 1 June, and £1,000 after: the limit is that £10,000 and £10,000 more.
    expect(pension('2026/27', '2026-06-01')).toMatchObject({ total: 11_000, annualAllowance: 20_000, remaining: 9000 });
  });

  it('that arrives after a statement of the year so far is added to it', async () => {
    const figure = (kind: Figure['kind'], amount: number): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: '2026/27', periodEnd: '2026-08-31', accountId: 'sipp', payer: 'Example Pensions', source: {}, createdAt: stamp });
    await store.addTransactions([tx('2026-05-01', 800, 'contribution'), tx('2026-07-01', 200, 'tax-relief'), tx('2026-08-20', 1600, 'contribution'), tx('2026-10-20', 400, 'tax-relief')], 'test');
    await store.addFigures([figure('pension_contribution_employee', 2400), figure('pension_tax_relief', 200)], 'test');
    expect(pensionTotals(store, taxYear(2026))).toMatchObject({ personal: 240_000, relief: 60_000, personalGross: 300_000 });
  });

  it('is still estimated for the rest of a payment that only part of it has reached', async () => {
    await store.addTransactions([tx('2026-03-20', 800, 'contribution'), tx('2026-04-06', 800, 'contribution'), tx('2026-05-20', 200.03, 'tax-relief')], 'test');
    expect(gross(2025)).toBe(1000);
    expect(gross(2026)).toBe(1000);
    expect(pension('2026/27').notes.join(' ')).toContain('the tax relief recorded on £800.00 of what you paid in is not all of it yet');
    await store.addTransactions([tx('2026-06-20', 199.97, 'tax-relief')], 'test');
    expect(gross(2026)).toBe(1000);
    expect(pension('2026/27').relief).toBe(200);
    expect(pension('2026/27').notes.join(' ')).not.toContain('is estimated');
  });

  describe('with a statement', () => {
    const figure = (kind: Figure['kind'], amount: number, periodEnd: string | undefined, year = '2025/26'): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: year, ...(periodEnd ? { periodEnd } : {}), accountId: 'sipp', payer: 'Example Pensions', source: {}, createdAt: stamp });
    const paid = 'pension_contribution_employee';
    const employer = 'pension_contribution_employer';
    const relief = 'pension_tax_relief';

    it('of only the employer’s money, counts yours and its relief once', async () => {
      await store.addTransactions([tx('2026-03-20', 800, 'contribution')], 'test');
      await store.addFigures([figure(employer, 100, '2026-03-31')], 'test');
      expect(gross(2025)).toBe(1000);
      await store.addTransactions([tx('2026-05-01', 200, 'tax-relief')], 'test');
      expect(pensionTotals(store, taxYear(2025))).toMatchObject({ personal: 80_000, relief: 20_000, personalGross: 100_000, employer: 10_000 });
      expect(gross(2026)).toBe(0);
    });

    it('of only the employer’s money, counts a payment after it once', async () => {
      await store.addTransactions([tx('2025-06-20', 800, 'contribution'), tx('2025-10-20', 800, 'contribution'), tx('2025-10-20', 50, 'employer-contribution')], 'test');
      await store.addFigures([figure(employer, 100, '2025-08-31')], 'test');
      expect(pensionTotals(store, taxYear(2025))).toMatchObject({ personal: 160_000, personalGross: 200_000, employer: 15_000 });
    });

    it('of only what you paid, counts the relief that arrives after it once', async () => {
      await store.addTransactions([tx('2026-03-20', 800, 'contribution'), tx('2026-05-01', 200, 'tax-relief')], 'test');
      await store.addFigures([figure(paid, 800, '2026-03-31')], 'test');
      expect(gross(2025)).toBe(1000);
      expect(gross(2026)).toBe(0);
    });

    it.each([
      ['to 5 April', '2026-04-05', 0, 200],
      ['with no last day', undefined, 0, 200],
      ['with part of the relief', '2026-04-05', 50, 150],
    ])('%s, has the relief that arrives after it on its payments', async (_, end, shown, late) => {
      await store.addTransactions([tx('2026-03-20', 800, 'contribution'), ...(shown ? [tx('2026-04-01', shown, 'tax-relief')] : []), tx('2026-05-10', late, 'tax-relief')], 'test');
      await store.addFigures([figure(paid, 800, end), figure(relief, shown, end)], 'test');
      expect(pensionTotals(store, taxYear(2025))).toMatchObject({ personal: 80_000, relief: 20_000, personalGross: 100_000 });
      expect(gross(2026)).toBe(0);
    });

    it('has it too when only the statement shows the payment', async () => {
      await store.addTransactions([tx('2026-05-10', 200, 'tax-relief')], 'test');
      await store.addFigures([figure(paid, 800, '2026-04-05'), figure(relief, 0, '2026-04-05')], 'test');
      expect(gross(2025)).toBe(1000);
      expect(gross(2026)).toBe(0);
    });

    it.each([undefined, '2026-04-05'])('never has more than its payments earn, when it shows the relief already (to %s)', async (end) => {
      await store.addTransactions([tx('2026-03-20', 800, 'contribution'), tx('2026-05-10', 200, 'tax-relief')], 'test');
      await store.addFigures([figure(paid, 800, end), figure(relief, 200, end)], 'test');
      expect(gross(2025)).toBe(1000);
      expect(gross(2026)).toBe(0);
    });

    it('that has payments and relief with no rows leaves the next year’s relief to its own payments', async () => {
      await store.addTransactions([tx('2026-05-10', 800, 'contribution'), tx('2026-06-20', 200, 'tax-relief')], 'test');
      await store.addFigures([figure(paid, 800, '2026-04-05'), figure(relief, 200, '2026-04-05')], 'test');
      expect(gross(2025)).toBe(1000);
      expect(gross(2026)).toBe(1000);
    });

    it.each([
      ['rows', [tx('2026-05-10', 200, 'tax-relief'), tx('2026-06-10', 800, 'contribution'), tx('2026-08-10', 200, 'tax-relief')]],
      ['no rows', []],
    ])('of the next year, does not count the relief on an earlier year’s payment again (%s)', async (_, rows) => {
      await store.addTransactions([tx('2026-03-20', 800, 'contribution'), ...rows], 'test');
      await store.addFigures([figure(paid, 800, '2026-04-05'), figure(relief, 0, '2026-04-05'), figure(paid, 800, '2027-04-05', '2026/27'), figure(relief, 400, '2027-04-05', '2026/27')], 'test');
      expect(gross(2025)).toBe(1000);
      expect(gross(2026)).toBe(1000);
    });

    describe('for a year whose relief only its statement shows', () => {
      const first = [figure(paid, 800, '2026-04-05'), figure(relief, 200, '2026-04-05')];
      const toJune = [figure(paid, 800, '2026-06-30', '2026/27'), figure(relief, 0, '2026-06-30', '2026/27')];
      const march = tx('2026-03-20', 800, 'contribution');
      const june = [tx('2026-06-01', 800, 'contribution'), tx('2026-08-01', 200, 'tax-relief')];
      const totals = (startYear: number) => pensionTotals(store, taxYear(startYear));

      it.each([
        ['no rows', [], toJune],
        ['no rows, and no statement of the next', [], []],
        ['its payment’s row', [march], toJune],
        ['its payment’s row, and no statement of the next', [march], []],
        ['its relief’s row and not its payment’s', [tx('2026-03-30', 200, 'tax-relief')], toJune],
      ])('leaves the next year’s relief to the next year’s payment (%s)', async (_, rows, next) => {
        await store.addTransactions([...rows, ...june], 'test');
        await store.addFigures([...first, ...next], 'test');
        expect(totals(2025)).toMatchObject({ personal: 80_000, relief: 20_000, personalGross: 100_000, notes: [] });
        expect(totals(2026)).toMatchObject({ personal: 80_000, relief: 20_000, personalGross: 100_000, notes: [] });
      });

      it('leaves relief in May to a payment in March of the next year', async () => {
        await store.addTransactions([tx('2027-03-20', 800, 'contribution'), tx('2027-05-10', 200, 'tax-relief')], 'test');
        await store.addFigures([...first, figure(paid, 800, '2027-04-05', '2026/27'), figure(relief, 0, '2027-04-05', '2026/27')], 'test');
        for (const year of [2025, 2026]) expect(totals(year)).toMatchObject({ relief: 20_000, personalGross: 100_000, notes: [] });
        expect(totals(2027)).toMatchObject({ relief: 0, personalGross: 0, notes: [] });
      });

      it.each([
        ['with no payment since', []],
        ['with a payment since that has its own', [tx('2026-05-01', 800, 'contribution'), tx('2026-07-01', 200, 'tax-relief')]],
      ])('counts a later row of that same relief once (%s)', async (_, rows) => {
        await store.addTransactions([march, tx('2026-05-10', 200, 'tax-relief'), ...rows], 'test');
        await store.addFigures(first, 'test');
        expect(totals(2025)).toMatchObject({ relief: 20_000, personalGross: 100_000, notes: [] });
        expect(totals(2026)).toMatchObject(rows.length ? { relief: 20_000, personalGross: 100_000, notes: [] } : { relief: 0, personalGross: 0, notes: [] });
      });

      it('still estimates a next year’s payment that has none yet', async () => {
        await store.addTransactions([june[0]!], 'test');
        await store.addFigures(first, 'test');
        expect(totals(2025)).toMatchObject({ personalGross: 100_000, notes: [] });
        expect(totals(2026)).toMatchObject({ relief: 0, personalGross: 100_000 });
        expect(totals(2026).notes.join(' ')).toContain('no tax-relief payments recorded yet');
      });

      it('moves no pennies of a statement’s rounding to the next year', async () => {
        await store.addTransactions([march, ...june], 'test');
        await store.addFigures([first[0]!, figure(relief, 199.99, '2026-04-05')], 'test');
        expect(totals(2025).personalGross).toBe(99_999);
        expect(totals(2026)).toMatchObject({ relief: 20_000, personalGross: 100_000, notes: [] });
      });

      it('keeps the relief on an earlier year’s payment there, and off the year after', async () => {
        await store.addTransactions([march, tx('2026-05-10', 200, 'tax-relief'), tx('2027-03-20', 800, 'contribution'), tx('2027-05-10', 200, 'tax-relief')], 'test');
        await store.addFigures([figure(paid, 800, '2027-04-05', '2026/27'), figure(relief, 200, '2027-04-05', '2026/27')], 'test');
        expect([gross(2025), gross(2026), gross(2027)]).toEqual([1000, 1000, 0]);
      });
    });

    describe('that gives one total and no relief', () => {
      const march = [tx('2026-03-20', 800, 'contribution')];
      const may = tx('2026-05-10', 200, 'tax-relief');
      const two = [tx('2025-06-20', 800, 'contribution'), tx('2025-08-20', 200, 'tax-relief'), ...march, may];
      it.each([
        ['the rows’ payments and their relief: gross', 1000, [...march, may], 80_000, 20_000, 100_000],
        ['the rows’ payments: net', 800, [...march, may], 80_000, 20_000, 100_000],
        ['the rows’ payments and the relief received by its day', 1800, two, 160_000, 40_000, 200_000],
        ['neither, with some payments missing: gross', 1500, [...march, may], 130_000, 20_000, 150_000],
        ['no payment’s row, and relief of the next year', 1000, [may], 100_000, 0, 100_000],
        ['no payment’s row, and the relief it earns: net', 800, [tx('2025-08-20', 200, 'tax-relief')], 80_000, 20_000, 100_000],
        ['no payment’s row, and the relief in it: gross', 1000, [tx('2025-08-20', 200, 'tax-relief')], 80_000, 20_000, 100_000],
        ['no relief’s row: gross', 1000, march, 100_000, 0, 100_000],
      ])('takes it as what the rows show it is (%s)', async (_, amount, rows, personal, late, total) => {
        await store.addTransactions(rows, 'test');
        await store.addFigures([figure(paid, amount, '2026-04-05')], 'test');
        expect(pensionTotals(store, taxYear(2025))).toMatchObject({ personal, relief: late, personalGross: total, notes: [] });
      });

      it('is the relief carried from the year before, when it is all the rows received', async () => {
        await store.addTransactions([...march, may], 'test');
        await store.addFigures([figure(paid, 200, '2027-04-05', '2026/27')], 'test');
        expect([gross(2025), gross(2026)]).toEqual([1000, 0]);
      });

      it('is that relief too to a day in the year, before the year’s own payment', async () => {
        await store.addTransactions([...march, may, tx('2026-08-01', 800, 'contribution'), tx('2026-10-01', 200, 'tax-relief')], 'test');
        await store.addFigures([figure(paid, 200, '2026-06-30', '2026/27')], 'test');
        expect([gross(2025), gross(2026)]).toEqual([1000, 1000]);
      });

      it('to a day in the year, adds what was paid in after it', async () => {
        await store.addTransactions([tx('2025-06-20', 800, 'contribution'), tx('2025-08-20', 200, 'tax-relief'), tx('2026-01-20', 1600, 'contribution'), tx('2026-03-20', 400, 'tax-relief')], 'test');
        await store.addFigures([figure(paid, 1000, '2025-09-30')], 'test');
        expect(pensionTotals(store, taxYear(2025))).toMatchObject({ personal: 240_000, relief: 60_000, personalGross: 300_000, notes: [] });
      });
    });
  });
});
