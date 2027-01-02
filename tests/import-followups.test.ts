// Smaller promises an import keeps: whose reading a draft is from, a payment that settles, the seam in a
// long screenshot, and a transfer recorded whole or not at all. All data here is invented.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { linkTransfers } from '../src/server/enrich';
import { overlappingRows } from '../src/server/ingest/dedup';
import { describeDetail, detailToAdd, fieldsInWords, fillIn } from '../src/shared/detail';
import { ExtractionSchema, type Company, type Draft, type Extraction, type ImportRecord, type Transaction } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';

const stamp = '2026-01-01T00:00:00+00:00';
const tx = (n: string, accountId: string, date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({ id: `tx_${n.padStart(16, '0')}`, accountId, date, amount, currency: 'GBP', description: 'SHOP', source: {}, createdAt: stamp, ...extra });
const csv = (...rows: string[]) => Buffer.from(`Date,Description,Amount\n${rows.join('\n')}\n`);

let app: Importing;
let reading: Extraction;
beforeEach(async () => {
  app = await importing([acct('everyday', 'current'), acct('saver', 'savings'), acct('euros', 'current', { currency: 'EUR' })], () => Promise.resolve(reading));
});
afterEach(async () => {
  await app.close();
});

describe('a draft sent as from an earlier reading', () => {
  it('is taken for one the import had, before and after a restart, and refused for one it never did', async () => {
    const r = await app.upload('list.csv', csv('01/09/2026,SHOP,-5.00'), 'everyday');
    const first = structuredClone(r);
    await app.svc.reprocess(r.id);
    const again = await app.settled(r.id);
    expect(again.runId).not.toBe(first.runId);
    const revision = () => app.svc.getPending(r.id)!.revision!;
    const extra: Draft = { ...first.draft!, sections: first.draft!.sections.map((s) => ({ ...s, transactions: [...s.transactions, { ...s.transactions[0]!, key: 's0-t9', amount: -500 }] })) };
    // Said to be of a reading there never was, a row that is not on the import would get past the check of its places.
    for (const send of [() => app.svc.updateDraft(r.id, extra, { revision: revision(), runId: 'run_made_up' }), () => app.svc.commit(r.id, extra, { revision: revision(), runId: 'run_made_up' })]) await expect(send()).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/a reading this import never had/) as string });
    expect(app.store.transactions('everyday')).toEqual([]);
    const kept = await app.svc.updateDraft(r.id, first.draft!, { revision: revision(), runId: first.runId });
    expect(kept.draftRunId).toBe(first.runId);
    // The record says which readings it had, so it is the same once the app has started again.
    (app.svc as unknown as { pending: Map<string, ImportRecord> }).pending.clear();
    await app.svc.init();
    await app.svc.updateDraft(r.id, first.draft!, { revision: revision(), runId: first.runId });
    const done = await app.svc.commit(r.id);
    expect(done).not.toHaveProperty('pastRunIds');
    expect((await app.store.readImport(r.id))).not.toHaveProperty('pastRunIds');
  });
});

describe('a file uploaded again onto an account', () => {
  it('goes there whatever the first upload is waiting for, and says so only when it does', async () => {
    const pin = async (fileName: string, bytes: Buffer, hintAccountId: string) => (await app.svc.create({ fileName, bytes, origin: 'upload', hintAccountId })).pinnedTo;
    // Its columns are still to be mapped.
    const unknown = Buffer.from('When,What,Out,In\n01/09/2026,CORNER SHOP,5.00,\n02/09/2026,PAY DAY,,9.00\n');
    const map = await app.upload('odd.csv', unknown);
    expect(map.status).toBe('needs_mapping');
    expect(await pin('odd.csv', unknown, 'saver')).toBe('saver');
    const mapped = await app.svc.applyMapping(map.id, map.mapping!.profile);
    expect(mapped.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'saver' });
    // It could not be read.
    const broken = Buffer.from('%PDF-1.4 nothing');
    reading = undefined as unknown as Extraction;
    const failed = await app.upload('letter.pdf', broken);
    expect(failed.status).toBe('failed');
    expect(await pin('letter.pdf', broken, 'saver')).toBe('saver');
    expect(app.svc.getPending(failed.id)!.hintAccountId).toBe('saver');
    // Two currencies: the part in the account's own goes there.
    const two = Buffer.from('Date,Details,Amount,Currency\n01/09/2026,SHOP ONE,-5.00,GBP\n02/09/2026,HOTEL,-9.00,USD\n');
    const split = await app.upload('two.csv', two);
    expect(await pin('two.csv', two, 'everyday')).toBe('everyday');
    expect(app.svc.getPending(split.id)!.draft!.sections.map((s) => [s.currency, s.target.mode === 'existing' && s.target.accountId])).toEqual([['GBP', 'everyday'], ['USD', false]]);
    expect(await pin('two.csv', two, 'everyday')).toBeUndefined();
    // An account in neither currency has no part of it.
    expect(await pin('two.csv', two, 'euros')).toBeUndefined();
  });
});

describe('a file uploaded to the wrong account of a bank whose exports look alike', () => {
  const export_ = (...rows: string[]) => Buffer.from(`Date,Time,Transaction Type,Transaction Description,Amount,Currency,Balance\n${rows.join('\n')}\n`);
  const file = export_('3 September 2026,09:00,Payment,From ALEX TAYLOR,40.00,GBP,61.20', '9 September 2026,09:00,Transfer,To Example Shop,-11.10,GBP,50.10');
  const warned = (r: ImportRecord) => app.svc.readiness(r).reasons.includes('this looks like another of your accounts');
  const held = (accountId: string, balanceAfter = 61.2) => app.store.addTransactions([tx('1', accountId, '2026-09-03', 40, { balanceAfter })], 'test');

  it('keeps your choice, says whose rows they are, and is not committed with the ready ones', async () => {
    await held('everyday');
    const r = await app.upload('list.csv', file, 'saver');
    const [s] = app.svc.withOtherAccounts(r).draft!.sections;
    expect(s).toMatchObject({ target: { mode: 'existing', accountId: 'saver' }, otherAccount: { accountId: 'everyday', why: expect.stringMatching(/^It fits your everyday better: 1 of its 2 rows recorded there, with the same balance/) as string } });
    expect(warned(r)).toBe(true);
    expect((await app.svc.commitReady()).committed).toEqual([]);
    // Moved there, the row it has is left out, the other is new, and there is nothing left to check.
    const moved = app.svc.redraftSection({ ...s!, target: { mode: 'existing', accountId: 'everyday' } }, r.id);
    expect(moved).not.toHaveProperty('otherAccount');
    expect(moved.transactions.map((t) => [t.status, t.include])).toEqual([['duplicate', false], ['new', true]]);
    const saved = await app.svc.updateDraft(r.id, { ...r.draft!, sections: [moved] }, { revision: app.svc.getPending(r.id)!.revision!, runId: r.runId });
    expect(app.svc.readiness(saved)).toEqual({ ready: true, reasons: [] });
  });

  it('says so again for another wrong account, or a new one, chosen on the review page', async () => {
    await app.store.setAccounts([...app.store.accounts, acct('spare', 'savings')]);
    await held('everyday');
    const r = await app.upload('list.csv', file, 'everyday');
    const [s] = app.svc.withOtherAccounts(r).draft!.sections;
    expect(s).not.toHaveProperty('otherAccount');
    expect(app.svc.redraftSection({ ...s!, target: { mode: 'existing', accountId: 'spare' } }, r.id).otherAccount?.accountId).toBe('everyday');
    expect(app.svc.redraftSection({ ...s!, target: { mode: 'new', account: { id: 'extra', name: 'Extra', type: 'current', currency: 'GBP' } } }, r.id).otherAccount?.accountId).toBe('everyday');
  });

  it('says so when only the balance it opens on is another account’s', async () => {
    await app.store.addTransactions([tx('1', 'everyday', '2026-08-30', -3, { balanceAfter: 21.2 })], 'test');
    const r = await app.upload('list.csv', file, 'saver');
    expect(app.svc.withOtherAccounts(r).draft!.sections[0]!.otherAccount).toMatchObject({ accountId: 'everyday', why: expect.stringMatching(/opens on that account's balance/) as string });
  });

  it('says nothing when the rows are as much the chosen account’s, one row alone agrees, or one account carries on from the other', async () => {
    await held('everyday', 99);
    const alone = await app.upload('list.csv', file, 'saver');
    expect(warned(alone)).toBe(false);
    await app.svc.discard(alone.id);
    await app.store.addTransactions([tx('2', 'everyday', '2026-08-30', -3, { balanceAfter: 21.2 })], 'test');
    await app.store.setAccounts(app.store.accounts.map((a) => (a.id === 'saver' ? { ...a, continues: { accountId: 'everyday', from: '2026-09-01' } } : a)));
    expect(warned(await app.upload('list.csv', file, 'saver'))).toBe(false);
  });

  it('says nothing of an account paid the same amounts on the same days, which its balances or the bank’s ids tell apart', async () => {
    await app.store.addTransactions([tx('1', 'everyday', '2026-09-03', 40, { balanceAfter: 940 }), tx('2', 'everyday', '2026-09-09', -11.1, { balanceAfter: 928.9 })], 'test');
    const twin = await app.upload('list.csv', file, 'saver');
    expect(app.svc.readiness(twin)).toEqual({ ready: true, reasons: [] });
    await app.svc.discard(twin.id);
    await app.store.addTransactions([tx('3', 'everyday', '2026-10-03', 40, { sourceId: 'A1' }), tx('4', 'everyday', '2026-10-09', -11.1, { sourceId: 'A2' })], 'test');
    const head = 'Transaction ID,Date,Time,Type,Name,Emoji,Category,Amount,Currency,Local amount,Local currency,Notes and #tags,Address,Receipt,Description,Category split,Money Out,Money In';
    const ids = (a: string, b: string) => Buffer.from(`${head}\n${a},03/10/2026,08:00:00,Faster payment,Alex,,Income,40.00,GBP,40.00,GBP,,,,FROM ALEX,,,40.00\n${b},09/10/2026,08:00:00,Card payment,Shop,,General,-11.10,GBP,-11.10,GBP,,,,SHOP,,-11.10,\n`);
    const other = await app.upload('ids.csv', ids('B1', 'B2'), 'saver');
    expect(other.draft!.sections[0]!.transactions.map((t) => t.detail?.sourceId)).toEqual(['B1', 'B2']);
    expect(warned(other)).toBe(false);
    expect(warned(await app.upload('same.csv', ids('A1', 'A2'), 'saver'))).toBe(true);
  });

  it('says nothing for an opening balance of whole pounds alone, or an account in another currency', async () => {
    await app.store.addTransactions([tx('1', 'everyday', '2026-08-30', -3, { balanceAfter: 21 }), tx('2', 'euros', '2026-09-03', 40, { currency: 'EUR', balanceAfter: 61 })], 'test');
    expect(warned(await app.upload('list.csv', export_('3 September 2026,09:00,Payment,From ALEX TAYLOR,40.00,GBP,61.00'), 'saver'))).toBe(false);
  });

  it('follows what is recorded while it waits: two uploaded together, the second to the wrong account', async () => {
    const first = await app.upload('first.csv', export_('3 September 2026,09:00,Payment,From ALEX TAYLOR,40.00,GBP,61.20'), 'everyday');
    const second = await app.upload('list.csv', file, 'saver');
    expect(warned(second)).toBe(false);
    const done = await app.svc.commitReady();
    expect([done.committed, done.skipped.map((x) => x.id)]).toEqual([[first.id], [second.id]]);
    expect(app.store.transactions('saver')).toEqual([]);
  });

  it('says so when its rows go to the account the one chosen carries on from', async () => {
    await app.store.setAccounts([...app.store.accounts.map((a) => (a.id === 'saver' ? { ...a, continues: { accountId: 'old-saver', from: '2026-11-01' } } : a)), acct('old-saver', 'savings', { status: 'closed', closedOn: '2026-10-31' })]);
    await held('everyday');
    const r = await app.upload('list.csv', file, 'saver');
    expect(r.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'old-saver' });
    expect(warned(r)).toBe(true);
  });
});

describe('a payment recorded while it was pending', () => {
  it('is settled by a document showing it settled, and nothing else of it changes', async () => {
    const pending = tx('1', 'everyday', '2026-09-01', -5, { pending: true });
    await app.store.addTransactions([pending], 'test');
    const r = await app.upload('list.csv', csv('01/09/2026,SHOP,-5.00'), 'everyday');
    const [row] = r.draft!.sections[0]!.transactions;
    expect(row).toMatchObject({ status: 'duplicate', include: false, adds: { include: true, fields: { pending: false } } });
    // That is something to record: it is not "nothing new".
    expect(app.svc.novelty().size).toBe(0);
    const done = await app.svc.commit(r.id);
    const after = app.store.transaction(pending.id)!;
    expect(after).not.toHaveProperty('pending');
    expect(after).toMatchObject({ date: pending.date, amount: pending.amount, description: pending.description, seenIn: [{ importId: r.id, added: expect.arrayContaining(['pending']) as unknown }] });
    expect(app.store.transactions('everyday')).toHaveLength(1);
    expect(done.result!.transactionsDetailed![0]!.added).toContain('pending');
  });

  it('is left pending by another that shows it pending too, or that you unticked', async () => {
    const shown = { date: '2026-09-01', amount: -5, description: 'SHOP' };
    const recorded = { date: '2026-09-01', description: 'SHOP', pending: true };
    expect(detailToAdd({ ...shown, pending: true }, recorded).fields).toEqual({});
    expect(detailToAdd(shown, { ...recorded, pending: undefined }).fields).toEqual({});
    const { patch, added } = fillIn(recorded, { pending: false });
    expect([Object.keys(patch), patch.pending, added]).toEqual([['pending'], undefined, ['pending']]);
    expect(fillIn({ ...recorded, pending: undefined }, { pending: false }).added).toEqual([]);
    expect(describeDetail({ pending: false })).toEqual([{ label: 'Status', value: 'Settled (recorded while it was pending)' }]);
    expect(fieldsInWords(['pending'])).toBe('that it settled');
    await app.store.addTransactions([tx('1', 'everyday', '2026-09-01', -5, { pending: true })], 'test');
    const r = await app.upload('list.csv', csv('01/09/2026,SHOP,-5.00'), 'everyday');
    const [s] = r.draft!.sections;
    await app.svc.commit(r.id, { ...r.draft!, sections: [{ ...s!, transactions: s!.transactions.map((t) => ({ ...t, adds: { ...t.adds!, include: false } })) }] });
    expect(app.store.transactions('everyday')[0]!.pending).toBe(true);
  });
});

describe('the seam in a long screenshot', () => {
  type Row = [date: string, description: string, amount: number, balanceAfter?: number];
  const rows = (...list: Row[]) => list.map(([date, description, amount, balanceAfter]) => ({ date, description, amount, ...(balanceAfter !== undefined ? { balanceAfter } : {}) }));
  const [a, b, c]: Row[] = [['2026-09-01', 'EXAMPLE GROCER', -12.5], ['2026-09-02', 'CORNER CAFE', -3.5], ['2026-09-03', 'EXAMPLE RAIL', -20]];

  it('shows as a run of rows straight after itself', () => {
    const at = (...list: Row[]) => overlappingRows(rows(...list)).map((x) => [x.at, x.proven]);
    expect(at(a!, b!, c!)).toEqual([]);
    expect(at(a!, b!, b!, c!)).toEqual([[2, false]]);
    expect(at(a!, b!, c!, b!, c!)).toEqual([[3, false], [4, false]]);
    // The same row again further on is another payment.
    expect(at(b!, c!, a!, b!)).toEqual([]);
    // Two of one payment move the balance twice; one read twice has the same balance after it.
    expect(at(['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER CAFE', -3.5, 93])).toEqual([]);
    const [grocer, cafe, again, rail]: [Row, Row, Row, Row] = [['2026-09-01', 'EXAMPLE GROCER', -12.5, 100], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER CAFÉ', -3.5, 96.5], ['2026-09-03', 'EXAMPLE RAIL', -20, 76.5]];
    expect(at(grocer, cafe, again)).toEqual([[2, true]]);
    expect(at(rail, cafe, again, grocer)).toEqual([[2, true]]);
    expect(at(cafe, rail, again, rail)).toEqual([[2, true], [3, true]]);
    // What is owed on a card goes up as it is spent on.
    expect(at(['2026-09-01', 'EXAMPLE GROCER', -12.5, 100], ['2026-09-02', 'CORNER CAFE', -3.5, 103.5], ['2026-09-02', 'CORNER CAFE', -3.5, 103.5])).toEqual([[2, true]]);
    // In and out again, twice, comes back to the same balances: not proven.
    expect(at(['2026-09-02', 'IN', 5, 105], ['2026-09-02', 'OUT', -5, 100], ['2026-09-02', 'IN', 5, 105], ['2026-09-02', 'OUT', -5, 100])).toEqual([[2, false], [3, false]]);
    expect(overlappingRows([{ ...rows(b!)[0]!, time: '09:00' }, { ...rows(b!)[0]!, time: '14:30' }])).toEqual([]);
  });

  it('is not proven by a balance that is the day’s, not the row’s: two coffees have the same one', () => {
    const at = (...list: Row[]) => overlappingRows(rows(...list)).map((x) => [x.at, x.proven]);
    const [grocer, cafe, rail]: [Row, Row, Row] = [['2026-09-01', 'EXAMPLE GROCER', -12.5, 103.5], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-03', 'EXAMPLE RAIL', -20, 76.5]];
    expect(at(grocer, cafe, cafe, rail)).toEqual([[2, false]]);
    expect(at(rail, cafe, cafe, grocer)).toEqual([[2, false]]);
    // The row after it follows from the day's balance as it would from the row's: that shows nothing.
    expect(at(cafe, cafe, rail)).toEqual([[1, false]]);
    expect(at(cafe, cafe)).toEqual([[1, false]]);
    // Another payment of that day has its balance too.
    expect(at(['2026-09-01', 'EXAMPLE GROCER', -12.5, 110], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER SHOP', -6.5, 96.5])).toEqual([[2, false]]);
  });

  const long = (height: number, shade: string) => sharp({ create: { width: 100, height, channels: 3, background: shade } }).png().toBuffer();
  const shows = (...list: Row[]) => ExtractionSchema.parse({ documentType: 'transactions_screenshot', accounts: [{ accountType: 'current', transactions: rows(...list) }], confidence: 'high' });

  it('is checked only on a screenshot read in parts: marked for you, with nothing left out', async () => {
    reading = shows(a!, b!, b!, c!);
    const r = await app.upload('IMG_0001.png', await long(400, '#111'), 'everyday');
    const got = r.draft!.sections[0]!.transactions;
    expect(got.map((t) => [t.description, t.include, Boolean(t.uncertain)])).toEqual([['EXAMPLE GROCER', true, false], ['CORNER CAFE', true, false], ['CORNER CAFE', true, true], ['EXAMPLE RAIL', true, false]]);
    expect(app.svc.readiness(r).reasons).toContain('1 row the reader was unsure of');
    const short = await app.upload('IMG_0002.png', await long(200, '#222'), 'everyday');
    expect(short.draft!.sections[0]!.transactions.every((t) => t.uncertain === undefined)).toBe(true);
  });

  it('two payments of a day whose balance is on each of its rows are both kept, and marked for you', async () => {
    reading = shows(['2026-09-01', 'EXAMPLE GROCER', -12.5, 103.5], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-03', 'EXAMPLE RAIL', -20, 76.5]);
    const r = await app.upload('IMG_0001.png', await long(400, '#111'), 'everyday');
    expect(r.draft!.sections[0]!.transactions.map((t) => [t.description, t.include, Boolean(t.uncertain)])).toEqual([['EXAMPLE GROCER', true, false], ['CORNER CAFE', true, false], ['CORNER CAFE', true, true], ['EXAMPLE RAIL', true, false]]);
    expect(r.draft!.notes.join(' ')).not.toMatch(/read twice/);
    expect(app.svc.readiness(r).ready).toBe(false);
  });

  it('a row its balance proves was read twice is left out, and said, however often it is drafted', async () => {
    reading = shows(['2026-09-01', 'EXAMPLE GROCER', -12.5, 100], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-02', 'CORNER CAFE', -3.5, 96.5], ['2026-09-03', 'EXAMPLE RAIL', -20, 76.5]);
    const r = await app.upload('IMG_0001.png', await long(400, '#111'), 'everyday');
    expect(r.draft!.sections[0]!.transactions.map((t) => [t.key, t.balanceAfter, t.uncertain])).toEqual([['s0-t0', 100, undefined], ['s0-t1', 96.5, undefined], ['s0-t2', 76.5, undefined]]);
    expect(r.draft!.notes).toContainEqual(expect.stringMatching(/^A row was read twice where two parts of this long screenshot overlap.*2 Sep 2026 CORNER CAFE -£3\.50\.$/));
    const before = structuredClone(r.draft);
    expect((await app.svc.refreshDraft(r.id)).draft).toEqual(before);
  });
});

describe('“Commit all ready”', () => {
  it('goes on past one whose check itself fails, in the middle of the others', async () => {
    const ids: string[] = [];
    for (const [i, d] of ['01', '02', '03'].entries()) ids.push((await app.upload(`${i}.csv`, csv(`${d}/09/2026,SHOP ${i},-${i + 5}.00`), 'everyday')).id);
    const check = app.svc.readiness.bind(app.svc);
    app.svc.readiness = (record, nothingNew) => {
      if (record.id === ids[1]) throw new TypeError('Cannot read it');
      return check(record, nothingNew);
    };
    const out = await app.svc.commitReady();
    expect(out.committed.sort()).toEqual([ids[0], ids[2]].sort());
    expect(out.failed).toEqual([{ id: ids[1], fileName: '1.csv', error: 'Cannot read it' }]);
  });
});

describe('transfers', () => {
  it('linked after a commit keep a category you give one side as they are being linked', async () => {
    const [out, into] = [tx('a1', 'everyday', '2026-09-01', -50, { description: 'TO RAINY DAY POT' }), tx('a2', 'saver', '2026-09-01', 50, { description: 'FROM BILLS HUB' })];
    await app.store.setAccounts([acct('everyday', 'current', { aliases: ['BILLS HUB'] }), acct('saver', 'savings', { aliases: ['RAINY DAY POT'] })]);
    await app.store.addTransactions([out, into], 'test');
    // Your edit is asked for first, and is still being written as the link is asked for.
    const yours = app.store.updateTransactions([{ id: out.id, patch: { category: 'gifts', categorisedBy: 'user' } }], 'test');
    const linked = linkTransfers(app.store, [into.id], 'test');
    await Promise.all([yours, linked]);
    // You said where the money went: it is not a transfer, and your category stands.
    expect(await linked).toBe(0);
    expect(app.store.transaction(out.id)).toMatchObject({ category: 'gifts', categorisedBy: 'user' });
    expect(app.store.transaction(out.id)).not.toHaveProperty('transferGroup');
    // With no such edit they are linked.
    await app.store.updateTransactions([{ id: out.id, patch: { category: undefined, categorisedBy: undefined } }], 'test');
    expect(await linkTransfers(app.store, [into.id], 'test')).toBe(1);
  });

  it('into books that are locked are refused before either side is recorded', async () => {
    const studio: Company = { id: 'studio', name: 'Example Studio Ltd', aliases: [], roles: ['director'], status: 'active', setBy: 'owner', createdAt: stamp, updatedAt: stamp } as unknown as Company;
    await app.store.setCompanies([studio]);
    await app.store.setAccounts([...app.store.accounts, acct('studio-current', 'current', { companyId: 'studio', includeInNetWorth: false }), acct('studio-saver', 'savings', { companyId: 'studio', includeInNetWorth: false })]);
    const stored = tx('b1', 'studio-current', '2026-03-01', -80, { description: 'TO SAVER' });
    await app.store.addTransactions([stored], 'test');
    await app.store.setCompanies([{ ...studio, books: { incorporatedOn: '2024-04-02', accountingReferenceDate: '03-31', periods: [], ctPeriods: [], filings: [], setBy: 'owner', updatedAt: stamp, lockedThrough: '2026-03-31' } }]);
    const r = await app.upload('saver.csv', csv('01/03/2026,FROM CURRENT,80.00', '05/03/2026,INTEREST,0.12'), 'studio-saver');
    const key = r.draft!.sections[0]!.transactions[0]!.key;
    const ref = { importId: r.id, key };
    if (app.svc.getPending(r.id)!.draft!.sections[0]!.transactions[0]!.transferMatch !== stored.id) await app.svc.linkRow(ref, { transactionId: stored.id });
    const { version } = app.store;
    await expect(app.svc.commit(r.id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^Nothing was recorded: .*books are locked through 31 Mar 2026/) as string });
    // Neither its rows, nor half a transfer.
    expect(app.store.version).toBe(version);
    expect(app.store.transactions('studio-saver')).toEqual([]);
    expect(app.store.transaction(stored.id)).toEqual(stored);
    expect(app.svc.getPending(r.id)!.status).toBe('review');
    // With the link taken away, it is recorded by itself.
    await app.svc.unlinkRow(ref);
    await app.svc.commit(r.id);
    expect(app.store.transactions('studio-saver')).toHaveLength(2);
    expect(app.store.transaction(stored.id)).not.toHaveProperty('transferGroup');
  });
});
