// Many new transactions in one write (src/server/store.ts, addTransactions). Every figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../src/server/store';
import type { Transaction } from '../src/shared/schema';

const stamp = '2026-01-01T00:00:00+00:00';
const row = (i: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${i.toString(16).padStart(16, '0')}`, accountId: 'current', date: '2026-03-02', amount: -1, currency: 'GBP', description: `EXAMPLE SHOP ${i}`, source: {}, ...extra });

describe('adding a batch of transactions', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-batch-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([{ id: 'current', name: 'Current', type: 'current', currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp }]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('takes the first of each id, in the batch and already here', async () => {
    expect(await store.addTransactions([row(1), row(2), row(1, { description: 'AGAIN' })], 'test')).toBe(2);
    expect(await store.addTransactions([row(2, { description: 'AGAIN' }), row(3), row(3, { description: 'AGAIN' }), row(1)], 'test')).toBe(1);
    expect(store.transactions('current').map((t) => t.description)).toEqual(['EXAMPLE SHOP 1', 'EXAMPLE SHOP 2', 'EXAMPLE SHOP 3']);
  });

  it('adds none when one is refused', async () => {
    await expect(store.addTransactions([row(1), row(2, { accountId: 'nowhere' })], 'test')).rejects.toThrow();
    expect(store.transactions('current')).toEqual([]);
    expect(await store.addTransactions([row(1)], 'test')).toBe(1);
  });

  it('looks for each row’s id once, not through every row before it', async () => {
    // Counted, not timed: 3,000 rows compared with each other would be 4.5 million looks.
    let looks = 0;
    const some = Array.prototype.some;
    const spy = vi.spyOn(Array.prototype, 'some').mockImplementation(function (this: unknown[], ...args) {
      looks += this.length;
      return some.apply(this, args);
    });
    try {
      expect(await store.addTransactions(Array.from({ length: 3_000 }, (_, i) => row(i)), 'test')).toBe(3_000);
    } finally {
      spy.mockRestore();
    }
    expect(looks).toBeLessThan(100_000);
  });
});
