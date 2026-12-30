// The return's CSV says what to pay HMRC and when, as its page does: the payments on account with the year's own
// balance, and what is left of them when the tax code collects it. Every company and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/server/app';
import { loadConfig } from '../src/server/config';
import { figureId } from '../src/server/ids';
import type { SelfAssessmentResponse } from '../src/shared/api';
import type { Figure } from '../src/shared/schema';

const stamp = '2026-10-01T09:00:00+01:00';
const HEAD = 'how,payment,due,amount';
const DIRECT = 'Paid to HMRC directly';

const fig = (kind: Figure['kind'], amount: number, payer: string): Figure => ({
  id: figureId(kind, amount, '2025/26', payer, kind, ''),
  kind,
  label: kind,
  amount,
  currency: 'GBP',
  taxYear: '2025/26',
  periodStart: '2025-04-06',
  periodEnd: '2026-04-05',
  payer,
  source: {},
  createdAt: stamp,
});

describe('the payments in the CSV of a return', () => {
  let dir: string;
  let app: App;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-25T12:00:00Z') });
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-return-csv-'));
    app = await createApp(loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), { version: 'test', env: {}, inbox: false });
  });
  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const get = (query = '') => app.app.request(`http://localhost/api/self-assessment?taxYear=2025/26${query}`, { headers: { host: 'localhost' } });
  const owed = async () => ((await (await get()).json()) as SelfAssessmentResponse).taxReturn!.owed;
  /** The payments, each a row under their heading; undefined when the file has none. */
  const payments = async () => (await (await get('&format=csv')).text()).split(`${HEAD}\n`)[1]?.split('\n\n')[0]!.trim().split('\n');
  const records = (pay: number, tax: number, interest: number) => app.ctx.store.addFigures([fig('gross_pay', pay, 'Oak Fabrication Ltd'), fig('tax_deducted', tax, 'Oak Fabrication Ltd'), fig('interest_paid', interest, 'Example Savings')], 'test: figures');

  it('has both payments on account, and January’s total with the first of them in it', async () => {
    // £40,000 of pay taxed in full, and £30,000 of interest with nothing taken off.
    await records(40_000, 5_486, 30_000);
    const o = await owed();
    expect(o.withCoding).toBeNull();
    // £70,000 of income: £37,700 at 20%, then £19,730 at 40% with £500 of interest tax-free.
    expect([o.balance, o.withoutCoding.dueJanuary, o.withoutCoding.dueJuly]).toEqual([9_746, 14_619, 4_873]);
    expect(await payments()).toEqual([
      `${DIRECT},Left to pay for 2025/26,2027-01-31,9746`,
      `${DIRECT},First payment on account for 2026/27,2027-01-31,4873`,
      `${DIRECT},Total to pay by 31 Jan 2027,2027-01-31,14619`,
      `${DIRECT},Second payment on account for 2026/27,2027-07-31,4873`,
    ]);
  });

  it('has both ways to pay when the tax code can collect the balance', async () => {
    await records(40_000, 5_486, 9_000);
    const o = await owed();
    expect(o.withCoding).toMatchObject({ coded: o.balance, dueJanuary: 0, dueJuly: 0, by: '2026-12-30' });
    expect(o.withoutCoding.poa.reason).toBe('due');
    const coded = 'Through your tax code (return sent online by 30 Dec 2026)';
    expect(await payments()).toEqual([
      `${coded},Collected through your pay from April 2027,,${o.balance}`,
      `${coded},Total to pay by 31 Jan 2027,2027-01-31,0`,
      `${coded},Second payment on account for 2026/27,2027-07-31,0`,
      `${DIRECT},Left to pay for 2025/26,2027-01-31,${o.balance}`,
      `${DIRECT},First payment on account for 2026/27,2027-01-31,${o.withoutCoding.poa.first}`,
      `${DIRECT},Total to pay by 31 Jan 2027,2027-01-31,${o.withoutCoding.dueJanuary}`,
      `${DIRECT},Second payment on account for 2026/27,2027-07-31,${o.withoutCoding.dueJuly}`,
    ]);
  });

  it('has none for a year that is owed back', async () => {
    await records(40_000, 6_000, 0);
    expect((await owed()).balance).toBe(-514);
    expect(await payments()).toBeUndefined();
  });
});
