// Which imports add nothing new is asked for with every read of the Import page (src/server/ingest/service.ts,
// `novelty`): worked out once, and again after anything it depends on changes. Every row is invented.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImportService } from '../src/server/ingest/service';
import { addDays } from '../src/shared/dates';
import type { Transaction } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';

const stamp = '2026-01-01T00:00:00+00:00';
const csv = (rows: [string, string, number][]) => Buffer.from(['Date,Description,Amount', ...rows.map((r) => r.join(','))].join('\n'));
/** A transaction's id: `tx_` and 16 hex digits. */
const idOf = (n: number) => `tx_${n.toString(16).padStart(16, '0')}`;
const tx = (n: number, date: string, amount: number, description: string): Transaction => ({ id: idOf(n), accountId: 'main', date, amount, description, currency: 'GBP', source: {}, createdAt: stamp, updatedAt: stamp });

let app: Importing;
beforeEach(async () => {
  app = await importing([acct('main', 'current'), acct('other', 'current')]);
});
afterEach(() => app.close());

/** What it says, checked against working it out afresh, and whether it was worked out for this. */
const ask = (svc: ImportService) => {
  const inside = svc as unknown as { findNovelty: () => ReadonlyMap<string, unknown> };
  const work = vi.spyOn(inside, 'findNovelty');
  const says = svc.novelty();
  const worked = work.mock.calls.length > 0;
  work.mockRestore();
  expect(says).toEqual(inside.findNovelty());
  return { ids: [...says.keys()].sort(), worked };
};
/** It is worked out again after `change`, once. */
const afterChange = async (change: () => Promise<unknown>): Promise<string[]> => {
  ask(app.svc);
  expect(ask(app.svc).worked).toBe(false);
  await change();
  const { ids, worked } = ask(app.svc);
  expect(worked).toBe(true);
  expect(ask(app.svc)).toEqual({ ids, worked: false });
  return ids;
};
const ROWS: [string, string, number][] = [['01/06/2026', 'EXAMPLE CAFE', -4.5], ['02/06/2026', 'EXAMPLE GROCER', -20.25]];
const recorded = () => app.store.addTransactions([tx(1, '2026-06-01', -4.5, 'EXAMPLE CAFE'), tx(2, '2026-06-02', -20.25, 'EXAMPLE GROCER')], 'test: rows');

describe('what adds nothing new', () => {
  it('is worked out again when what is recorded changes', async () => {
    const { id } = await app.upload('june.csv', csv(ROWS), 'main');
    expect(ask(app.svc).ids).toEqual([]);
    // Its rows are recorded: it adds nothing. One is taken away: it does again.
    expect(await afterChange(recorded)).toEqual([id]);
    expect(await afterChange(() => app.store.deleteTransactions([idOf(1)], 'test: delete'))).toEqual([]);
    expect(await afterChange(() => app.store.addTransactions([tx(3, '2026-06-01', -4.5, 'EXAMPLE CAFE')], 'test: back'))).toEqual([id]);
    expect(await afterChange(() => app.store.updateTransactions([{ id: idOf(3), patch: { date: '2026-01-01' } }], 'test: edit'))).toEqual([]);
    await afterChange(() => app.store.setAccounts(app.store.accounts.map((a) => ({ ...a, name: `${a.name} 2` }))));
    await afterChange(() => app.store.load());
  });

  it('is worked out again when an import waiting comes, changes or goes', async () => {
    await recorded();
    let june = '';
    expect(await afterChange(async () => (june = (await app.upload('june.csv', csv(ROWS), 'main')).id))).toEqual([june]);
    // Moved to an account that has none of its rows, then back.
    const moveTo = async (accountId: string) => {
      const r = app.svc.getPending(june)!;
      await app.svc.updateDraft(june, { ...r.draft!, sections: r.draft!.sections.map((s) => app.svc.redraftSection({ ...s, target: { mode: 'existing', accountId } }, june)) });
    };
    expect(await afterChange(() => moveTo('other'))).toEqual([]);
    expect(await afterChange(() => moveTo('main'))).toEqual([june]);
    expect(await afterChange(async () => {
      await app.svc.reprocess(june);
      // Being read again, it is not waiting for review.
      expect(ask(app.svc).ids).toEqual([]);
      await app.settled(june);
    })).toEqual([june]);
    // One that has all another shows covers it, until it is discarded.
    const later: [string, string, number][] = [['10/06/2026', 'EXAMPLE SHOP', -7.35]];
    const { id: small } = await app.upload('small.csv', csv(later), 'main');
    let big = '';
    expect(await afterChange(async () => (big = (await app.upload('big.csv', csv([...later, ['11/06/2026', 'EXAMPLE RAIL', -31.4]]), 'main')).id))).toEqual([june, small].sort());
    expect(await afterChange(() => app.svc.discard(big))).toEqual([june]);
    expect(await afterChange(() => app.svc.dismiss(june))).toEqual([]);
    expect(await afterChange(() => app.svc.commit(small))).toEqual([]);
    expect(app.svc.listPending()).toEqual([]);
  });

  it('is never what it was before a change that could not be saved', async () => {
    await recorded();
    const { id } = await app.upload('june.csv', csv(ROWS), 'main');
    expect(ask(app.svc).ids).toEqual([id]);
    const full = () => Promise.reject(new Error('No space left on the device'));
    // The import's: its draft is the new one, under the revision it had.
    const save = vi.spyOn(app.work, 'saveRecord').mockImplementation(full);
    const r = app.svc.getPending(id)!;
    await expect(app.svc.updateDraft(id, { ...r.draft!, sections: r.draft!.sections.map((s) => ({ ...s, target: { mode: 'existing', accountId: 'other' } })) })).rejects.toThrow('No space');
    expect(ask(app.svc).ids).toEqual([]);
    save.mockRestore();
    // The data's.
    const write = vi.spyOn(app.store as unknown as { writeText: typeof full }, 'writeText').mockImplementation(full);
    await expect(app.store.deleteTransactions([idOf(1)], 'test: delete')).rejects.toThrow('No space');
    expect(ask(app.svc).worked).toBe(true);
    write.mockRestore();
  });

  it('takes no time to speak of for 5,000 rows against 5,000, and none when asked again', async () => {
    const day = (i: number) => addDays('2022-01-01', Math.floor(i / 4));
    const amount = (i: number) => -(100 + ((i * 37) % 9000)) / 100;
    await app.store.addTransactions(Array.from({ length: 5000 }, (_, i) => tx(i, day(i), amount(i), `EXAMPLE SHOP ${i % 40}`)), 'test: many');
    await app.upload('many.csv', csv(Array.from({ length: 5000 }, (_, i) => [day(i).split('-').reverse().join('/'), `EXAMPLE SHOP ${i % 40}`, amount(i) - 500])), 'main');
    const from = performance.now();
    const says = app.svc.novelty();
    expect(performance.now() - from).toBeLessThan(2000);
    const again = performance.now();
    for (let i = 0; i < 100; i++) expect(app.svc.novelty()).toBe(says);
    expect(performance.now() - again).toBeLessThan(200);
  });
});
