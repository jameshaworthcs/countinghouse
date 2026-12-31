// The tax band from the salary in Settings, which is before pension contributions taken from pay (docs/FORMULAS.md
// §11, "Tax band"), and what rests on it: the Personal Savings Allowance and the rate on gains. Figures are invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import type { Store } from '../src/server/store';
import type { AllowancesResponse, CgtResponse } from '../src/shared/api';
import { emptyTaxInputs, taxOutcome } from '../src/shared/planning';
import type { Account, Figure, Transaction } from '../src/shared/schema';

const stamp = '2026-04-06T00:00:00+00:00';
const YEAR = '2026/27';
type Method = NonNullable<NonNullable<Account['pension']>['method']>;
const acct = (id: string, type: Account['type'], method?: Method): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, openedOn: '2026-04-06', createdAt: stamp, updatedAt: stamp, ...(method ? { pension: { method } } : {}) });
let n = 0;
const hex = () => (n++).toString(16).padStart(16, '0');
const fig = (kind: Figure['kind'], amount: number, extra: Partial<Figure> = {}): Figure => ({ id: `fig_${hex()}`, kind, label: kind, amount, currency: 'GBP', taxYear: YEAR, source: {}, createdAt: stamp, ...extra });
const trade = (date: string, side: 'buy' | 'sell', units: number, cash: number): Transaction => ({ id: `tx_${hex()}`, accountId: 'broker', date, amount: side === 'buy' ? -cash : cash, currency: 'GBP', description: side, category: 'trade', trade: { side, units, isin: 'GB00EXAMPLE1', name: 'Example Widgets plc' }, source: {} });

describe('the band from a salary in Settings', () => {
  let dir: string;
  let app: App;
  let store: Store;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-20T12:00:00Z') });
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-band-'));
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
    store = app.ctx.store;
    // £8,000 of gains, so £5,000 of them taxed.
    await store.setAccounts([acct('broker', 'gia'), acct('work', 'workplace_pension', 'net_pay')]);
    await store.addTransactions([trade('2026-05-01', 'buy', 100, 2_000), trade('2026-09-01', 'sell', 100, 10_000)], 'test');
  });
  afterEach(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    vi.useRealTimers();
  });

  const get = async <T>(url: string) => (await (await app.app.request(`http://127.0.0.1/api${url}`, { headers: { host: '127.0.0.1' } })).json()) as T;
  const salary = (grossSalary: number) => store.setProfile({ ...store.profile, grossSalary });
  const paid = (own: number, employer = 0) => store.addFigures([...(own ? [fig('pension_contribution_employee', own, { accountId: 'work' })] : []), ...(employer ? [fig('pension_contribution_employer', employer, { accountId: 'work' })] : [])], 'test');
  const method = (m: Method) => store.setAccounts([acct('broker', 'gia'), acct('work', 'workplace_pension', m)]);
  /** The band, what the savings allowance is, and the tax on the £5,000 with how much of it is at each rate. */
  const now = async () => {
    const a = await get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`);
    const { tax } = await get<CgtResponse>(`/cgt/${encodeURIComponent(YEAR)}`);
    return { band: a.taxBand.band, total: a.taxBand.total, personalAllowance: a.taxBand.personalAllowance, savings: a.savings.allowance, cgt: tax!.amount, atLower: tax!.periods[0]!.atLower, atHigher: tax!.periods[0]!.atHigher };
  };

  it.each(['net_pay', 'salary_sacrifice'] as const)('£50,270: contributions by %s bring £52,000 back to the basic band', async (m) => {
    await method(m);
    await salary(52_000);
    expect(await now()).toMatchObject({ band: 'higher', total: 52_000, savings: 500, cgt: 1_200, atLower: 0, atHigher: 5_000 });
    await paid(5_200, 3_000);
    // £46,800 leaves £50,270 − £46,800 = £3,470 of the basic rate band: at 18%, and £1,530 at 24%.
    expect(await now()).toMatchObject({ band: 'basic', total: 46_800, savings: 1_000, cgt: 991.8, atLower: 3_470, atHigher: 1_530 });
  });

  it.each(['net_pay', 'salary_sacrifice'] as const)('£100,000: contributions by %s keep the whole personal allowance', async (m) => {
    await method(m);
    await salary(104_000);
    expect(await now()).toMatchObject({ band: 'higher', personalAllowance: 10_570, savings: 500, cgt: 1_200 });
    await paid(5_200);
    expect(await now()).toMatchObject({ band: 'higher', total: 98_800, personalAllowance: 12_570, savings: 500, cgt: 1_200, atLower: 0 });
  });

  it.each(['net_pay', 'salary_sacrifice'] as const)('£125,140: contributions by %s bring £130,000 back from the additional band', async (m) => {
    await method(m);
    await salary(130_000);
    expect(await now()).toMatchObject({ band: 'additional', savings: 0, cgt: 1_200 });
    await paid(10_000);
    expect(await now()).toMatchObject({ band: 'higher', total: 120_000, personalAllowance: 2_570, savings: 500, cgt: 1_200, atLower: 0 });
  });

  it('is to the pound at each threshold', async () => {
    await paid(1_000);
    for (const [threshold, at, over] of [[50_270, 'basic', 'higher'], [125_140, 'higher', 'additional']] as const) {
      await salary(threshold + 1_000);
      expect((await now()).band).toBe(at);
      await salary(threshold + 1_001);
      expect((await now()).band).toBe(over);
    }
    for (const [gross, left] of [[101_000, 12_570], [101_002, 12_569]] as const) {
      await salary(gross);
      expect((await now()).personalAllowance).toBe(left);
    }
  });

  it('says what the pay is, and takes off no more than there is', async () => {
    await salary(52_000);
    const pay = () => get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`).then((a) => [a.taxBand.lines[0], a.savings.notes[0]]);
    expect((await pay())[0]).toMatchObject({ label: 'Pay (your salary in Settings)', amount: 52_000 });
    await paid(5_200);
    expect(await pay()).toEqual([{ label: 'Pay (your salary in Settings, less what went into your pension before tax)', amount: 46_800, kind: 'pay' }, 'Your basic-rate band is estimated from your salary in Settings, less what went into your pension before tax; your P60 settles it.']);
    // All of the salary went in, or more: it is set, so the note does not ask for it.
    const note = async () => (await get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`)).taxBand.notes.join(' ');
    for (const all of [5_200, 4_000]) {
      await salary(all);
      expect((await now()).total).toBe(0);
      expect(await note()).toContain('Import your P60 or your payslips.');
      expect(await note()).not.toContain('add your salary');
    }
    const { grossSalary: _, ...unset } = store.profile;
    await store.setProfile(unset);
    expect(await note()).toContain('or add your salary in Settings');
  });

  it('takes nothing off for relief at source, which widens the band instead', async () => {
    await method('relief_at_source');
    await salary(52_000);
    await store.addFigures([fig('pension_contribution_employee', 4_160, { accountId: 'work' }), fig('pension_tax_relief', 1_040, { accountId: 'work' })], 'test');
    expect(await now()).toMatchObject({ band: 'basic', total: 52_000, savings: 1_000, atLower: 3_470 });
  });

  it('guesses nothing of sacrificed pay a statement shows as the employer’s, and says so', async () => {
    await method('salary_sacrifice');
    await salary(52_000);
    await paid(0, 8_000);
    expect(await now()).toMatchObject({ band: 'higher', total: 52_000, savings: 500 });
    const notes = async () => (await get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`)).taxBand.notes.join(' ');
    expect(await notes()).toContain('The band may be lower: your pension statement shows what you give up by salary sacrifice as your employer’s money.');
    // The same money by net pay is the employer's and nobody's doubt.
    await method('net_pay');
    expect(await notes()).not.toContain('may be lower');
  });

  it('takes nothing off a document’s pay, which is after them already', async () => {
    await salary(52_000);
    await paid(5_200);
    await store.addFigures([fig('gross_pay', 51_000, { payer: 'Example Ltd', label: 'P60', periodStart: '2026-04-06', periodEnd: '2027-04-05' })], 'test');
    expect(await now()).toMatchObject({ band: 'higher', total: 51_000 });
  });

  it('leaves the pension taper where Planning has it, whatever is paid in and how', async () => {
    const thousands = (max: number) => fc.integer({ min: 0, max }).map((k) => k * 1_000);
    const [pays, pensions, employers] = [thousands(200).map((x) => x + 150_000), thousands(60), thousands(60)];
    for (const [gross, pension, employerPension] of fc.sample(fc.tuple(pays, pensions, employers), { numRuns: 12, seed: 7 })) {
      for (const m of ['net_pay', 'salary_sacrifice'] as const) {
        await method(m);
        await salary(gross);
        for (const f of [...store.figures]) await store.deleteFigure(f.id, 'test');
        await paid(pension, employerPension);
        const a = await get<AllowancesResponse>(`/allowances?taxYear=${YEAR}`);
        const lab = taxOutcome({ ...emptyTaxInputs(2026), pay: gross, pension, pensionMethod: m === 'net_pay' ? 'net-pay' : 'salary-sacrifice', employerPension });
        expect(a.pension.annualAllowance, `${m} ${gross} ${pension} ${employerPension}`).toBe(lab.pension.allowance);
      }
    }
  });
});
