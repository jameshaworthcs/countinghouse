// The review page's own copy of a draft (src/web/lib/review-state.ts): answers that come back late or
// out of order, another account chosen twice, a new reading over changes not saved. And what an
// import says while it is read (src/web/lib/import-status.ts). All data is invented.

import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { PendingImport } from '../src/shared/api';
import { DraftSchema, SettingsSchema, type Draft, type DraftSection, type DraftTransaction } from '../src/shared/schema';
import { readerOf, readingLine } from '../src/web/lib/import-status';
import { choose, chosen, edit, editSection, EMPTY_REVIEW, isChecking, isDirty, keepMine, keptByServer, load, notChecked, receive, savedAs, withServerLinks, type ReviewState, type ServerCopy } from '../src/web/lib/review-state';

const row = (key: string, amount: number, extra: Partial<DraftTransaction> = {}): DraftTransaction => ({ key, include: true, status: 'new', date: '2026-09-01', amount, description: `ROW ${key}`, ...extra });
const section = (extra: Partial<DraftSection> = {}): DraftSection => ({ key: 's0', detected: {}, target: { mode: 'skip' }, currency: 'GBP', recordBalance: true, balance: 250, readBalance: 250, balanceDate: '2026-09-20', recordHoldings: false, holdings: [], transactions: [row('s0-t0', -5), row('s0-t1', -6)], ...extra });
const draft = (...sections: DraftSection[]): Draft => DraftSchema.parse({ documentType: 'bank_statement', sections, figures: [], notes: [] });
const copy = (revision: number, d: Draft | undefined, runId = 'run_1', status: ServerCopy['status'] = 'review', draftRunId?: string): ServerCopy => ({ status, revision, runId, ...(draftRunId !== undefined ? { draftRunId } : {}), ...(d ? { draft: d } : {}) });
const to = (accountId: string): DraftSection['target'] => ({ mode: 'existing', accountId });
const s0 = (s: ReviewState) => s.draft!.sections[0]!;

describe('the review page’s copy of a draft', () => {
  const server = draft(section(), section({ key: 's1', transactions: [row('s1-t0', -7)] }));
  const open = () => receive(EMPTY_REVIEW, copy(4, server));

  it('takes the server’s copy while you have changed nothing, and none asked for before it', () => {
    const s = open();
    expect(s).toMatchObject({ base: { revision: 4, runId: 'run_1' }, readingId: 'run_1', newer: null });
    expect(isDirty(s)).toBe(false);
    const again = draft(section({ transactions: [row('s0-t0', -44)] }));
    const next = receive(s, copy(5, again, 'run_2'));
    expect(next).toMatchObject({ readingId: 'run_2', newer: null });
    expect(s0(next).transactions[0]!.amount).toBe(-44);
    expect(receive(next, copy(4, server))).toBe(next);
    // While it is read again there is no draft to take.
    expect(receive(next, copy(6, undefined, 'run_3', 'processing'))).toBe(next);
  });

  it('a new reading over changes not saved is yours to choose, and shown once you do', () => {
    const mine = editSection(open(), 's0', (x) => ({ ...x, balanceDate: '2026-09-07' }));
    const fresh = copy(7, draft(section({ transactions: [row('s0-t0', -44)] })), 'run_2');
    const asked = receive(mine, fresh);
    expect(asked.newer).toBe('reading');
    expect(s0(asked).balanceDate).toBe('2026-09-07');
    expect(asked.base!.revision).toBe(4); // Saved now, it is refused as older.
    const shown = load(asked, fresh);
    expect(s0(shown).transactions.map((t) => t.amount)).toEqual([-44]);
    expect([isDirty(shown), shown.newer, shown.readingId]).toEqual([false, null, 'run_2']);
    const kept = keepMine(asked, fresh);
    expect([isDirty(kept), kept.newer, kept.base!.revision]).toEqual([true, null, 7]);
    // Its rows are still the earlier reading's, which the server is told.
    expect(kept.readingId).toBe('run_1');
    expect(receive(kept, fresh)).toBe(kept);
    // Saved, they still are: only the import says so, as the latest reading is the other one.
    const saved = savedAs(kept, copy(8, kept.draft!, 'run_2', 'review', 'run_1'), kept.edits);
    expect([isDirty(saved), saved.readingId, saved.base!.runId]).toEqual([false, 'run_1', 'run_2']);
    expect(load(shown, copy(9, server, 'run_2', 'review', '')).readingId).toBe('');
    // Changed elsewhere, with the same reading: asked too.
    expect(receive(mine, copy(5, draft(section({ balance: 1 }))))).toMatchObject({ newer: 'draft', base: { revision: 4 } });
  });

  it('links made from another import’s page come in beside changes not saved, and nothing else does', () => {
    const link = { pendingLink: { importId: 'imp_20260920_120000_0002', key: 's0-t0' }, transferMatchBy: 'user' as const, category: 'savings-transfer', categorisedBy: 'transfer' as const, counterpartyAccountId: 'saver' };
    const linked: Draft = { ...server, notes: ['A note about it'], sections: [section({ transactions: [row('s0-t0', -5, link), row('s0-t1', -6)] }), server.sections[1]!] };
    // You moved the section, which found a match of its own there, and set a category.
    const mine = editSection(open(), 's0', (x) => ({ ...x, target: to('saver'), transactions: x.transactions.map((t) => (t.key === 's0-t1' ? { ...t, transferMatch: 'tx_00000000000000aa', category: 'rent', categorisedBy: 'user' as const } : t)) }));
    const s = receive(mine, copy(5, linked));
    expect(s).toMatchObject({ newer: null, base: { revision: 5 } });
    expect(isDirty(s)).toBe(true);
    expect(s0(s).target).toEqual(to('saver'));
    expect(s0(s).transactions).toEqual([expect.objectContaining(link), expect.objectContaining({ transferMatch: 'tx_00000000000000aa', category: 'rent' })]);
    expect(s.draft!.notes).toEqual(['A note about it']);
    // And taken away again, with the category it set.
    const unlinked = receive(s, copy(6, server));
    expect(s0(unlinked).transactions[0]).toEqual(row('s0-t0', -5));
    expect(withServerLinks(server, server, server)).toEqual(server);
  });

  it('what you change while it is being saved is still to save', () => {
    const mine = editSection(open(), 's0', (x) => ({ ...x, balance: 1 }));
    const sent = mine.edits;
    const answer = copy(5, draft(...mine.draft!.sections));
    expect(isDirty(savedAs(mine, answer, sent))).toBe(false);
    const meanwhile = editSection(mine, 's0', (x) => ({ ...x, balance: 2 }));
    const s = savedAs(meanwhile, answer, sent);
    expect([isDirty(s), s0(s).balance, s.base!.revision]).toEqual([true, 2, 5]);
    // Marked on the server with something to check, your changes with it: its copy comes in.
    const marked = copy(6, draft(section({ balance: 1, numberNotPrinted: '1234' })));
    expect(s0(receive(keptByServer(mine, sent), marked)).numberNotPrinted).toBe('1234');
    // Committed from another tab, what was recorded is shown.
    expect(receive(mine, { ...copy(0, server, 'run_1', 'committed') })).toMatchObject({ newer: null, edits: 1, saved: 1 });
  });

  describe('another account chosen for a section', () => {
    const asked = (s: ReviewState, account: string, request: number) => ({ s: choose(s, 's0', to(account), request), sent: { ...s0(s), target: to(account) } });
    /** The server's answer: the £5 row is recorded there already, and the balance is owed. */
    const answer = (sent: DraftSection): DraftSection => ({ ...sent, matchReason: 'Chosen by you', balance: -250, readBalance: -250, transactions: sent.transactions.map((t) => (t.key === 's0-t0' ? { ...t, status: 'duplicate' as const, include: false, duplicateOf: 'tx_00000000000000aa' } : { ...t, category: 'groceries', categorisedBy: 'builtin' as const })) });

    it('twice quickly, only the last choice’s answer counts, whichever comes last', () => {
      const first = asked(open(), 'saver', 1);
      const second = asked(first.s, 'card', 2);
      expect(s0(second.s).target).toEqual(to('card'));
      expect(isChecking(second.s)).toBe(true);
      const done = chosen(second.s, 's0', 2, second.sent, answer(second.sent));
      expect(isChecking(done)).toBe(false);
      const late = chosen(done, 's0', 1, first.sent, { ...answer(first.sent), balance: 999 });
      expect(late).toBe(done);
      expect(s0(late)).toMatchObject({ target: to('card'), balance: -250 });
      // The first answer in before the last is not the one waited for either.
      expect(chosen(second.s, 's0', 1, first.sent, answer(first.sent))).toBe(second.s);
      // Nor is one for a section left out since, or for a reading there is another of now.
      expect(s0(chosen(choose(second.s, 's0', { mode: 'skip' }), 's0', 2, second.sent, answer(second.sent))).target).toEqual({ mode: 'skip' });
      const reread = load(second.s, copy(9, server, 'run_2'));
      expect(chosen(reread, 's0', 2, second.sent, answer(second.sent))).toBe(reread);
    });

    it('takes what the server worked out, and nothing you changed since you chose it', () => {
      const { s, sent } = asked(open(), 'card', 1);
      let now = editSection(s, 's0', (x) => ({ ...x, balanceDate: '2026-09-07', transactions: x.transactions.map((t) => (t.key === 's0-t1' ? { ...t, category: 'rent', categorisedBy: 'user' as const, date: '2026-09-03' } : t)) }));
      now = editSection(now, 's1', (x) => ({ ...x, balance: 12 }));
      now = edit(now, (d) => ({ ...d, notes: ['Mine'] }));
      const done = chosen(now, 's0', 1, sent, answer(sent));
      expect(s0(done)).toMatchObject({ target: to('card'), balance: -250, readBalance: -250, balanceDate: '2026-09-07', matchReason: 'Chosen by you' });
      expect(s0(done).transactions).toEqual([
        { ...row('s0-t0', -5), status: 'duplicate', include: false, duplicateOf: 'tx_00000000000000aa' },
        { ...row('s0-t1', -6), date: '2026-09-03', category: 'rent', categorisedBy: 'user' },
      ]);
      expect(done.draft!.sections[1]!.balance).toBe(12);
      expect(done.draft!.notes).toEqual(['Mine']);
      // A balance you typed meanwhile is yours, whatever its sign; a row you ticked adds nothing to another.
      const typed = editSection(s, 's0', (x) => ({ ...x, balance: 300, transactions: x.transactions.map((t) => (t.key === 's0-t0' ? { ...t, include: false } : t)) }));
      const ticked = editSection(typed, 's0', (x) => ({ ...x, transactions: x.transactions.map((t) => (t.key === 's0-t1' ? { ...t, include: false } : t)) }));
      const adds = { include: true, fields: { time: '10:15' }, differs: [] };
      const withAdds = { ...answer(sent), transactions: answer(sent).transactions.map((t) => ({ ...t, include: true, adds })) };
      const merged = s0(chosen(ticked, 's0', 1, sent, withAdds));
      expect(merged).toMatchObject({ balance: 300, readBalance: -250 });
      expect(merged.transactions.map((t) => [t.include, t.adds?.include])).toEqual([[false, true], [false, true]]);
      expect(s0(chosen(s, 's0', 1, sent, withAdds)).transactions.map((t) => [t.include, t.adds?.include])).toEqual([[true, false], [true, false]]);
    });

    it('that could not be checked says so, and is not ready to save until it is', () => {
      const { s } = asked(open(), 'card', 1);
      const failed = notChecked(s, 's0', 1, 'Couldn’t reach Counting House');
      expect(failed.unchecked).toEqual({ s0: 'Couldn’t reach Counting House' });
      expect(isChecking(failed)).toBe(true);
      expect(isChecking(choose(failed, 's0', { mode: 'skip' }))).toBe(false);
      expect(notChecked(choose(failed, 's0', to('saver'), 2), 's0', 1, 'late').unchecked).toEqual({});
    });
  });

  it('is a page of its own for each import: nothing of one stays under another’s', async () => {
    // Imported by a name TypeScript does not follow, as the tests are checked without JSX.
    const page = '../src/web/pages/Review';
    const { default: ReviewById } = (await import(page)) as { default: () => ReactElement };
    const keyAt = (id: string) => {
      let key: string | null = null;
      const Probe = () => {
        key = ReviewById().key;
        return null;
      };
      renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: [`/import/${id}`] }, createElement(Routes, null, createElement(Route, { path: '/import/:id', element: createElement(Probe) }))));
      return key;
    };
    // React makes a component afresh, state and all, when its key changes.
    expect(keyAt('imp_20260920_120000_0001')).toBe('imp_20260920_120000_0001');
    expect(keyAt('imp_20260920_120000_0002')).toBe('imp_20260920_120000_0002');
  });
});

describe('what an import says while it is read', () => {
  const settings = SettingsSchema.parse({});
  const now = Date.parse('2026-09-20T12:05:30+01:00');
  const p = (status: PendingImport['status'], mediaType: string, extraction: Partial<PendingImport['extraction']> = {}) => ({ status, document: { id: 'doc_00000000000000ab', sha256: 'ab'.repeat(32), fileName: 'a', mediaType, size: 1 }, extraction: { warnings: [], ...extraction } });

  it('names who reads it, by how it was asked for or by the settings', () => {
    expect(readerOf(undefined, { models: { ...settings.models, tasks: { 'read-document': { engine: 'claude-cli' } } } })).toEqual({ name: 'Claude', local: false });
    expect(readerOf(undefined, { models: { ...settings.models, tasks: { 'read-document': { engine: 'inference' } } } })).toEqual({ name: 'the local model', local: true });
    expect(readerOf({ engine: 'ocr' }, settings)).toEqual({ name: 'offline OCR', local: true });
    expect(readerOf({ model: 'vision-extract' }, settings)).toEqual({ name: 'the local model', local: true });
  });

  it('says how long it has taken and what it waits for, and never how long is left', () => {
    const [local, claude] = [{ name: 'the local model', local: true }, { name: 'Claude', local: false }];
    const startedAt = '2026-09-20T12:02:00+01:00';
    expect(readingLine(p('queued', 'application/pdf'), local, now)).toBe('waiting its turn: the local model reads a few at a time');
    expect(readingLine(p('processing', 'application/pdf', { startedAt }), local, now)).toBe('being read by the local model on this machine, 3 min so far. It takes minutes, and a long statement can take half an hour');
    expect(readingLine(p('processing', 'image/png', { startedAt }), claude, now)).toBe('being read by Claude, 3 min so far');
    expect(readingLine(p('processing', 'image/png', { startedAt: '2026-09-20T12:05:10+01:00' }), claude, now)).toBe('being read by Claude');
    expect(readingLine(p('processing', 'text/csv'), claude, now)).toBe('being read');
    expect(readingLine(p('processing', 'application/pdf', { startedAt, waiting: { since: startedAt, reason: 'The local model cannot take it yet: its GPU is lent to another program' } }), local, now)).toMatch(/^The local model cannot take it yet: its GPU is lent to another program \(waiting since \d\d:02\)$/);
  });
});
