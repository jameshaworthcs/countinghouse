// The dividends a drawdown plan starts from (docs/FORMULAS.md §23, "Where it starts"): what the general
// investment account paid, as a share of its value. Every figure here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allowances } from '../src/server/analytics/allowances';
import { BalanceEngine } from '../src/server/analytics/balances';
import { Coverage } from '../src/server/analytics/coverage';
import { investments } from '../src/server/analytics/investments';
import { planningDefaults } from '../src/server/analytics/planning';
import { balanceId, transactionId } from '../src/server/ids';
import { Store } from '../src/server/store';
import { addDays, today } from '../src/shared/dates';
import { drawdownPath } from '../src/shared/planning';
import type { Account, Figure, Transaction } from '../src/shared/schema';
import { taxYear, taxYearOf } from '../src/shared/uk';

const stamp = '2026-01-01T00:00:00+00:00';
const NOW = today();
/** Days of the last whole tax year. */
const lastYear = taxYear(taxYearOf(NOW).startYear - 1);
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const paid = (accountId: string, category: string, description: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: transactionId(accountId, addDays(lastYear.start, 60), amount, description, 0), accountId, date: addDays(lastYear.start, 60), amount, currency: 'GBP', description, category, categorisedBy: 'user', source: {}, ...extra });

let dir: string;
let store: Store;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'finance-yield-'));
  store = await Store.open(path.join(dir, 'data'));
  await store.setAccounts([acct('current', 'current'), acct('gia', 'gia')]);
  await store.addBalances([{ id: balanceId('gia', NOW, 100_000, 'statement'), accountId: 'gia', date: NOW, balance: 100_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
});
afterEach(async () => {
  store.stopWatching();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

const start = () => {
  const engine = new BalanceEngine(store);
  return planningDefaults(store, engine, { allowances: (y) => allowances(store, y, NOW, engine), investments: () => investments(store, engine), coverage: new Coverage(store) }, NOW);
};

describe('the yield a drawdown plan starts from', () => {
  it('is what the general investment account paid, not a dividend from your own company', async () => {
    await store.setCompanies([{ id: 'example-studio', name: 'EXAMPLE STUDIO LTD', holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }]);
    await store.addTransactions([paid('gia', 'investment-income', 'DIVIDEND EXAMPLE FUND', 2000), paid('current', 'dividends', 'EXAMPLE STUDIO LTD DIVIDEND', 30_000, { company: { id: 'example-studio', as: 'dividend', setBy: 'user' } })], 'test');
    const d = start();
    expect(d.inputs.drawdown.giaYield).toBe(0.02);
    expect(d.seeds.drawdown.notes.join(' ')).toContain('Dividends paid into your other accounts are not in the yield');
    // At 20% the plan would tax £20,000 a year of dividends that the investments do not pay.
    const plan = { ...d.inputs.drawdown, age: 60, retireAge: 60, toAge: 61, spending: 0, statePension: 0, otherPension: 0 };
    expect(drawdownPath(plan, { on: NOW }).years[0]!.tax).toBe(0);
  });

  it('is nothing when only another account was paid dividends', async () => {
    await store.addTransactions([paid('current', 'dividends', 'EXAMPLE TRADING LTD DIVIDEND', 5000)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0);
  });

  it('counts a voucher about the account, though the money went to the bank', async () => {
    const day = addDays(lastYear.start, 60);
    await store.addTransactions([paid('current', 'dividends', 'EXAMPLE HOLDINGS PLC DIVIDEND', 1500)], 'test');
    await store.addFigures([{ id: 'fig_0000000000000001', kind: 'dividends_paid', label: 'Dividend', amount: 1500, currency: 'GBP', taxYear: lastYear.label, date: day, accountId: 'gia', payer: 'Example Holdings plc', source: {}, createdAt: stamp }], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.015);
  });

  const document = (id: number, amount: number, label: string, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${id.toString(16).padStart(16, '0')}`, kind: 'dividends_paid', label, amount, currency: 'GBP', taxYear: lastYear.label, payer: 'Vanguard', source: {}, createdAt: stamp, ...extra });
  const wholeYear = { periodStart: lastYear.start, periodEnd: lastYear.end };
  const notes = () => start().seeds.drawdown.notes.join(' ');

  it('is never under nothing, when an adjustment takes more back than was paid', async () => {
    await store.addTransactions([paid('current', 'dividends', 'EXAMPLE TRADING LTD DIVIDEND', 3000)], 'test');
    await store.addFigures([document(1, -2000, 'Dividend adjustment', { accountId: 'gia' })], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0);
  });

  it('is never over 20%', async () => {
    await store.addTransactions([paid('gia', 'investment-income', 'DIVIDEND EXAMPLE FUND', 30_000)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.2);
  });

  describe('from a provider with an ISA of yours too', () => {
    beforeEach(() => store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' }), acct('isa', 'stocks_isa', { institutionId: 'vanguard' })]));

    it.each([
      ['with no period', {}],
      ['for the year', wholeYear],
    ])('leaves out dividends a document gives no account (%s)', async (_, period) => {
      for (const [i, label] of ['ISA dividends', 'Dividends'].entries()) {
        await store.addFigures([document(1, 2000, 'Dividends', { accountId: 'gia', ...period }), document(2 + i, 5000, label, period)], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.02);
      }
      expect(notes()).toContain('may be from an ISA or a pension');
    });

    it('counts those whose words say the general account', async () => {
      await store.addFigures([document(1, 2000, 'General investment account dividends', wholeYear), document(2, 1000, 'Non-ISA dividends', wholeYear), document(3, 5000, 'GIA and ISA dividends', wholeYear)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.03);
    });

    it('keeps what the account’s own rows show, when an unclear document stands for them', async () => {
      await store.addTransactions([paid('gia', 'investment-income', 'DIVIDEND EXAMPLE FUND', 2000)], 'test');
      await store.addFigures([document(1, 7000, 'Dividends', wholeYear)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.02);
    });
  });

  it('takes a document with no account as the provider’s one account, unless its words say an ISA', async () => {
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' })]);
    await store.addFigures([document(1, 2000, 'Dividends', wholeYear)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.02);
    await store.addFigures([document(2, 5000, 'ISA dividends', wholeYear)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.02);
  });

  it.each([
    ['its name', 'My Broker'],
    ['its name with “Ltd”, in capitals', 'MY BROKER LTD'],
  ])('finds the one account at a provider you added yourself (%s)', async (_, payer) => {
    await store.setInstitutions([{ id: 'my-broker', name: 'My Broker', kind: 'investment_platform' }]);
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'my-broker' })]);
    await store.addFigures([document(1, 2000, 'Dividends', { payer, ...wholeYear })], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.02);
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'my-broker' }), acct('isa', 'stocks_isa', { institutionId: 'my-broker' })]);
    expect(start().inputs.drawdown.giaYield).toBe(0);
    expect(notes()).toContain('may be from an ISA or a pension');
  });

  describe.each([
    ['in the catalogue', 'vanguard', 'Vanguard'],
    ['you added yourself', 'my-broker', 'My Broker'],
  ])('from the one account at a provider %s, with dividends on its own rows', (_, institutionId, payer) => {
    beforeEach(async () => {
      if (institutionId === 'my-broker') await store.setInstitutions([{ id: institutionId, name: payer, kind: 'investment_platform' }]);
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId })]);
      await store.addTransactions([paid('gia', 'investment-income', 'DIVIDEND EXAMPLE FUND', 2000)], 'test');
    });

    it.each([
      ['for the year', wholeYear],
      ['with no period', {}],
      ['with no period, that names the account', { accountId: 'gia' }],
    ])('counts them once beside a document of the same dividends (%s)', async (_, extra) => {
      await store.addFigures([document(1, 2000, 'Dividends', { payer, ...extra })], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.02);
      expect(notes()).not.toContain('A document’s dividends are left out');
    });

    it.each([
      ['a document for a period with none of them', 1000, { periodStart: addDays(lastYear.start, 90), periodEnd: lastYear.end }, 0.03],
      ['a voucher for one payment', 1000, { date: addDays(lastYear.start, 200) }, 0.03],
      ['an adjustment that takes some back', -1000, {}, 0.01],
    ])('still counts %s', async (_, amount, extra, rate) => {
      await store.addFigures([document(1, amount, 'Dividends', { payer, ...extra })], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(rate);
    });
  });

  describe('when a document is left out for an account’s own rows', () => {
    const PARTIAL = 'cover only part of the document’s period';
    const half = addDays(lastYear.start, 180);
    const covers = (accountId: string, from: string, to: string) => store.addCoverageConfirmations([{ id: `cov_${from.replaceAll('-', '').padStart(12, '0')}`, accountId, from, to, confirmedAt: stamp }]);
    const row = (accountId: string, amount: number) => store.addTransactions([paid(accountId, 'investment-income', 'DIVIDEND EXAMPLE FUND', amount)], 'test');
    const dealing = (id: string, extra: Partial<Account> = {}) => acct(id, 'gia', { name: 'Example Dealing', institutionId: 'vanguard', ...extra });
    /** About the account, from a payer that is not its provider: it is not matched to the account's rows. */
    const leftOut = (amount: number, id = 1) => document(id, amount, 'Dividends', { accountId: 'gia', payer: 'Example Custodian' });
    beforeEach(async () => {
      await store.setAccounts([acct('current', 'current'), dealing('gia')]);
      await row('gia', 500);
    });

    it('says the yield may be too low when they cover part of its period', async () => {
      await covers('gia', lastYear.start, half);
      await store.addFigures([leftOut(2000)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.005);
      expect(notes()).toContain('The dividends on the rows of Example Dealing count instead, and its records cover only part of the document’s period, so the yield may be too low');
    });

    it('never gives less than the provider’s document without saying so', async () => {
      await covers('gia', lastYear.start, half);
      await store.addFigures([document(1, 2000, 'Dividends')], 'test');
      expect(start().inputs.drawdown.giaYield === 0.02 || notes().includes(PARTIAL)).toBe(true);
    });

    it('says so for a gap in the middle of its period', async () => {
      await covers('gia', lastYear.start, half);
      await covers('gia', addDays(half, 30), lastYear.end);
      await store.addFigures([leftOut(2000)], 'test');
      expect(notes()).toContain(PARTIAL);
    });

    it('says nothing when they cover all of its period', async () => {
      await covers('gia', lastYear.start, lastYear.end);
      await store.addFigures([leftOut(2000)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.005);
      expect(notes()).not.toContain(PARTIAL);
    });

    it('says nothing when they cover every day since the account opened', async () => {
      await store.setAccounts([acct('current', 'current'), dealing('gia', { openedOn: addDays(lastYear.start, 55) })]);
      await covers('gia', addDays(lastYear.start, 55), lastYear.end);
      await store.addFigures([leftOut(2000)], 'test');
      expect(notes()).not.toContain(PARTIAL);
    });

    it('says nothing when they already come to the document’s amount', async () => {
      await covers('gia', lastYear.start, half);
      await store.addFigures([leftOut(500)], 'test');
      expect(notes()).not.toContain(PARTIAL);
    });

    it.each([
      ['there is no document', []],
      ['the document counts, standing for them', [document(1, 2000, 'Dividends', wholeYear)]],
      ['a voucher counts beside them', [document(1, 1000, 'Dividend', { date: addDays(lastYear.start, 200) })]],
      ['another document counts for the year', [document(1, 2000, 'Dividends', wholeYear), leftOut(2000, 2)]],
      ['another document counts for the days they do not cover', [document(1, 1500, 'Dividends', { periodStart: addDays(half, 1), periodEnd: lastYear.end }), leftOut(2000, 2)]],
    ])('says nothing when %s', async (_, figures) => {
      await covers('gia', lastYear.start, half);
      if (figures.length) await store.addFigures(figures, 'test');
      expect(notes()).not.toContain(PARTIAL);
    });

    it.each(['stocks_isa', 'sipp'] as const)('says nothing about the rows of another wrapper (%s)', async (type) => {
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia'), acct('sheltered', type, { institutionId: 'vanguard' })]);
      await row('sheltered', 500);
      await covers('sheltered', lastYear.start, half);
      await store.addFigures([document(1, 2000, 'Dividends'), document(2, 2000, 'Dividends', { accountId: 'sheltered' })], 'test');
      expect(notes()).not.toContain(PARTIAL);
    });

    it('says nothing of an account with no value, which is not in the yield', async () => {
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia'), dealing('unvalued')]);
      await row('unvalued', 300);
      await covers('unvalued', lastYear.start, half);
      await store.addFigures([document(1, 2000, 'Dividends')], 'test');
      expect(notes()).toContain('Example Dealing has no value recorded today');
      expect(notes()).not.toContain(PARTIAL);
    });

    it('names the one of several whose rows cover part of its period', async () => {
      await store.setAccounts([acct('current', 'current'), dealing('gia'), dealing('second', { name: 'Example Shares' })]);
      await store.addBalances([{ id: balanceId('second', NOW, 100_000, 'statement'), accountId: 'second', date: NOW, balance: 100_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
      await row('second', 300);
      await covers('gia', lastYear.start, lastYear.end);
      await covers('second', lastYear.start, half);
      await store.addFigures([document(1, 2000, 'Dividends')], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.004);
      expect(notes()).toContain('The dividends on the rows of Example Dealing and Example Shares count instead, and the records of Example Shares cover only part');
    });
  });

  describe('from a provider you added whose name has a catalogue one in it', () => {
    const friends = { id: 'vanguard-friends', name: 'Vanguard Friends Broker', kind: 'investment_platform' as const };
    const statement = () => store.addFigures([document(1, 2000, 'Dividends', { payer: friends.name, ...wholeYear })], 'test');

    it('is about your account there', async () => {
      await store.setInstitutions([friends]);
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: friends.id })]);
      await statement();
      expect(start().inputs.drawdown.giaYield).toBe(0.02);
    });

    it.each([
      ['with none on its own', 0],
      ['with the same on its own', 2000],
    ])('keeps the rows of your account at the catalogue one (%s)', async (_, own) => {
      await store.setInstitutions([friends]);
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: friends.id }), acct('other', 'gia', { institutionId: 'vanguard' })]);
      await store.addBalances([{ id: balanceId('other', NOW, 100_000, 'statement'), accountId: 'other', date: NOW, balance: 100_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');
      await store.addTransactions([paid('other', 'investment-income', 'DIVIDEND EXAMPLE FUND', 1000), ...(own ? [paid('gia', 'investment-income', 'DIVIDEND EXAMPLE SHARES', own)] : [])], 'test');
      await statement();
      // £3,000 on £200,000.
      expect(start().inputs.drawdown.giaYield).toBe(0.015);
    });

    it('is the catalogue one when you have no account at the one you added', async () => {
      await store.setInstitutions([{ ...friends, name: 'Vanguard' }]);
      await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' })]);
      await store.addFigures([document(1, 2000, 'Dividends', wholeYear)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.02);
    });
  });

  it.each(['Dividends outside your individual savings account', 'Dividends outside  your individual-savings  account'])('counts a document whose words say it is outside an individual savings account (%s)', async (label) => {
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' })]);
    await store.addFigures([document(1, 2000, label, wholeYear)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.02);
  });

  it.each(['JISA dividends', 'Junior ISA dividends', 'LISA dividends', 'Individual savings account dividends', 'Junior individual savings account dividends', 'Individual-savings-account dividends', 'Individual  savings  accounts dividends'])('leaves out a document of another wrapper at the provider of its one account (%s)', async (label) => {
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' })]);
    await store.addFigures([document(1, 5000, label, wholeYear)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0);
    expect(notes()).toContain('may be from an ISA or a pension');
  });

  describe('from a provider with two general accounts of yours', () => {
    const gias = [acct('current', 'current'), acct('gia', 'gia', { institutionId: 'vanguard' }), acct('second', 'gia', { name: 'Example Dealing', institutionId: 'vanguard' })];
    const isa = acct('isa', 'stocks_isa', { institutionId: 'vanguard' });
    const value = () => store.addBalances([{ id: balanceId('second', NOW, 100_000, 'statement'), accountId: 'second', date: NOW, balance: 100_000, currency: 'GBP', kind: 'statement', source: {}, createdAt: stamp }], 'test');

    it.each([
      ['with no other account there', 'Dividends', gias, wholeYear],
      ['with no other account there, and no period', 'Dividends', gias, {}],
      ['whose words say a general account', 'General investment account dividends', gias, wholeYear],
      ['whose words say a general account, beside an ISA', 'GIA dividends', [...gias, isa], wholeYear],
    ])('counts a document that names neither towards both (%s)', async (_, label, accounts, period) => {
      await store.setAccounts(accounts);
      await value();
      await store.addFigures([document(1, 2000, label, period)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.01);
      expect(notes()).not.toContain('A document’s dividends are left out');
    });

    it.each([
      ['an ISA there too', 'Dividends', [...gias, isa]],
      ['words that say an ISA', 'JISA dividends', gias],
    ])('leaves it out, with a note, for %s', async (_, label, accounts) => {
      await store.setAccounts(accounts);
      await value();
      await store.addFigures([document(1, 2000, label, wholeYear)], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0);
      expect(notes()).toContain('may be from an ISA or a pension');
    });

    describe('whose own rows show dividends too', () => {
      const own = (accountId: string, amount: number) => paid(accountId, 'investment-income', 'DIVIDEND EXAMPLE FUND', amount);
      beforeEach(async () => {
        await store.setAccounts(gias);
        await value();
      });

      it.each([
        ['for the year', wholeYear],
        ['with no period', {}],
      ])('leaves out a document of the same dividends (%s)', async (_, period) => {
        await store.addTransactions([own('gia', 1200), own('second', 800)], 'test');
        await store.addFigures([document(1, 2000, 'Dividends', period)], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.01);
        expect(notes()).not.toContain('A document’s dividends are left out');
      });

      it.each([
        ['for the year', wholeYear],
        ['with no period', {}],
      ])('names the one with none, when it leaves out a document that may have its dividends (%s)', async (_, period) => {
        await store.addTransactions([own('gia', 500)], 'test');
        await store.addFigures([document(1, 2000, 'Dividends', period)], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.0025);
        expect(notes()).toContain('does not say which of your general investment accounts they are from. The dividends on those accounts’ own rows count instead, and Example Dealing has none in the document’s period');
      });

      it('leaves it out when a document about one of them stands for its rows', async () => {
        await store.addTransactions([own('gia', 1200), own('second', 800)], 'test');
        await store.addFigures([document(1, 1200, 'Dividends', { accountId: 'gia', ...wholeYear }), document(2, 2000, 'Dividends', wholeYear)], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.01);
      });

      it('counts it when the rows are outside its period', async () => {
        await store.addTransactions([own('gia', 1200), own('second', 800)], 'test');
        await store.addFigures([document(1, 2000, 'Dividends', { periodStart: addDays(lastYear.start, 90), periodEnd: lastYear.end })], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.02);
      });

      it('counts a voucher for one payment beside them', async () => {
        await store.addTransactions([own('gia', 1200), own('second', 800)], 'test');
        await store.addFigures([document(1, 2000, 'Dividend', { date: addDays(lastYear.start, 200) })], 'test');
        expect(start().inputs.drawdown.giaYield).toBe(0.02);
      });
    });

    it('leaves it out, with a note, when one of them has no value', async () => {
      await store.setAccounts(gias);
      await store.addFigures([document(1, 2000, 'GIA dividends', wholeYear), document(2, 1000, 'Dividends', { accountId: 'gia', ...wholeYear })], 'test');
      expect(start().inputs.drawdown.giaYield).toBe(0.01);
      expect(notes()).toContain('does not say which of your general investment accounts they are from, and Example Dealing has no value recorded today');
    });
  });

  it('leaves out an account with no value, and names it', async () => {
    await store.setAccounts([acct('current', 'current'), acct('gia', 'gia'), acct('other', 'gia', { name: 'Example Dealing' })]);
    await store.addTransactions([paid('gia', 'investment-income', 'DIVIDEND EXAMPLE FUND', 2000)], 'test');
    expect(notes()).not.toContain('no value recorded');
    await store.addTransactions([paid('other', 'investment-income', 'DIVIDEND EXAMPLE SHARES', 5000)], 'test');
    expect(start().inputs.drawdown.giaYield).toBe(0.02);
    expect(notes()).toContain('Example Dealing has no value recorded today');
  });
});
