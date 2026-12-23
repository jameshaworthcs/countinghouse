// The last four digits a reader gives, checked against the PDF's own text (docs/INGESTION.md,
// "Account numbers"): one the text does not print is never used to match, rule out, name or set up
// an account, and holds the import for a look. All data here is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/server/config';
import { transactionId } from '../src/server/ids';
import { markNotPrinted, printsEnding } from '../src/server/ingest/account-number';
import { buildDraft, draftIsClean } from '../src/server/ingest/draft';
import type { EngineResult } from '../src/server/ingest/engines';
import { assessNovelty } from '../src/server/ingest/novelty';
import { ImportService } from '../src/server/ingest/service';
import { compareReading } from '../src/server/ingest/reread';
import { assessReading, compareReadings } from '../src/server/ingest/verify';
import { WorkArea } from '../src/server/ingest/workarea';
import { ModelRegistry } from '../src/server/models/registry';
import { ModelRuntime } from '../src/server/models/runtime';
import { Store } from '../src/server/store';
import { ExtractionSchema, type Account, type DocumentRef, type Draft, type ImportRecord } from '../src/shared/schema';
import type { TaskChoice } from '../src/shared/tasks';
import { textPdf } from './pdf';

const PAGE = ['Transactions', 'JO BLOGGS', '5558321 - ISA', 'Page viewed 02/05/2026', '14/04/2026 SUBSCRIPTION 200.00 250.00', '20/04/2026 FUND PURCHASE 150.00 100.00'];
const TEXT = PAGE.join('\n');
// The text pdftotext gives for `textPdf(PAGE)`, so this needs no pdftotext (CI has none).
vi.mock('../src/server/ingest/govuk', async (original) => ({ ...(await original<typeof import('../src/server/ingest/govuk')>()), pdfText: () => Promise.resolve({ layout: TEXT, raw: TEXT }) }));

const stamp = '2026-01-01T00:00:00+00:00';
const acct = (id: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name: id, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
const doc: DocumentRef = { id: 'doc_00000000000000a1', sha256: 'a1'.repeat(32), fileName: 'page.pdf', mediaType: 'application/pdf', size: 1 };

describe('printsEnding', () => {
  it.each<[string, string, boolean]>([
    ['5558321 - ISA', '8321', true],
    ['Account ••••8321', '8321', true],
    ['Account ****8321.', '8321', true],
    ['Account ...8321', '8321', true],
    ['Card 1234 5678 9012 83 21', '8321', true],
    ['Account 5555-8321, GBP', '8321', true],
    ['5558321 - ISA', '4321', false],
    ['83210 is longer', '8321', false],
    ['Viewed 02/05/2026 for £2026.00, 1,202 and 10.2026', '2026', false],
    ['nothing at all', '12', false],
    ['Sort code 12-34-56', '1234', false],
    ['Sort code 12-34-56 Account 12348321', '8321', true],
    ['Reference 8321X', '8321', false],
    ['Sort code 12–34–56', '3456', false],
    ['Sort code 12 - 34 - 56', '3456', false],
    ['Tax year 2026/27, 2026-27 or 2026–2027', '2026', false],
    ['Tax year 2026/27', '2627', false],
    ['Account 8321 - 0099', '8321', false],
    ['Account 83 - 21', '8321', true],
    ['Account 83\u200921', '8321', true],
    ['5558321 - 02/05/2026', '8321', true],
    ['Viewed 2026-05-02, 2 May 2026, May 2026 and May 2, 2026', '2026', false],
    ['Viewed 2026-05-02', '0502', false],
    ['Total £1,234', '34', false],
    ['Account 83  21', '8321', true],
    ['Account 83–21', '8321', true],
    ['Account 8321-0099', '8321', false],
    ['Mary 8321', '8321', true],
    ['Marketing 2026', '2026', true],
  ])('in %j, %j: %j', (text, digits, expected) => {
    expect(printsEnding(text, digits)).toBe(expected);
  });
});

describe('with a store', () => {
  let dir: string;
  let store: Store;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-account-number-'));
    store = await Store.open(path.join(dir, 'data'));
    await store.setAccounts([acct('isa', 'stocks_isa', { name: 'Example ISA', institutionId: 'vanguard', last4: '8321' })]);
  });
  afterEach(async () => {
    store.stopWatching();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const rows = [
    { date: '2026-04-14', amount: 200, description: 'SUBSCRIPTION', balanceAfter: 250 },
    { date: '2026-04-20', amount: -150, description: 'FUND PURCHASE', balanceAfter: 100 },
  ];
  const record = () =>
    store.addTransactions(
      rows.map((r, i) => ({ id: transactionId('isa', r.date, r.amount, r.description, i), accountId: 'isa', date: r.date, amount: r.amount, currency: 'GBP', description: r.description, balanceAfter: r.balanceAfter, source: { importId: 'imp_20260401_000000_aaaa' } })),
      'test',
    );
  const reading = (account: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    ExtractionSchema.parse({ documentType: 'transactions_screenshot', institutionName: 'Vanguard', documentDate: '2026-05-02', accounts: [{ institutionName: 'Vanguard', accountName: 'ISA', last4: '4321', currency: 'GBP', runningBalanceOf: 'cash', transactions: rows, ...account }], confidence: 'high', ...extra });
  const draftOf = (extraction = reading(), pageText: string | undefined = TEXT, extra: Record<string, unknown> = {}) => buildDraft(extraction, { store, document: doc, uploadedOn: '2026-05-02', pageText, ...extra });
  const assess = (draft: Draft) => assessReading(draft, { accountTypeOf: () => 'stocks_isa', latest: '2026-05-02', warnings: [] });
  const pending = (draft: Draft): ImportRecord => ({ id: 'imp_20260502_120000_aaaa', status: 'review', createdAt: '2026-05-02T12:00:00+00:00', updatedAt: '2026-05-02T12:00:00+00:00', origin: 'upload', document: doc, extraction: { warnings: [] }, draft });

  it('a misread digit no longer makes a new account of one whose number is printed and rows are recorded', async () => {
    await record();
    const s = draftOf().sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.matchReason).toMatch(/2 rows recorded there.*ending 4321.*isn’t in the PDF’s text.*not used.*ending 8321, is/);
    expect(s.transactions.every((t) => t.status === 'duplicate' && !t.include)).toBe(true);
    // Kept only for the check: never learned by an account, or given to a new one.
    expect(s.detected.last4).toBeUndefined();
    expect(s.numberNotPrinted).toBe('4321');
  });

  it('is read a second time, held for review, and never "nothing new"', async () => {
    await record();
    const draft = draftOf();
    expect(assess(draft).problems.join()).toMatch(/account number.*own text/);
    expect(assessNovelty([pending(draft)], store).size).toBe(0);
    // With the right number it is none of these.
    const right = draftOf(reading({ last4: '8321' }));
    expect(right.sections[0]!.numberNotPrinted).toBeUndefined();
    expect(assess(right).problems).toEqual([]);
  });

  it('asks which account, never setting one up, when nothing printed points to one', async () => {
    for (const draft of [draftOf(reading({ last4: '4321' }), TEXT.replace('5558321', 'Your')), (await store.setAccounts([]), draftOf())]) {
      expect(draft.sections[0]!.target).toEqual({ mode: 'skip' });
      expect(draft.sections[0]!.matchReason).toMatch(/ending 4321.*choose the account/);
      expect(draft.sections[0]!.suggestedAccountId).toBeUndefined();
    }
  });

  it('a number printed as a nominated account’s does not choose it: its rows must be there too', async () => {
    // A new saver's own number is in a box; the page prints another of yours as where money is paid to.
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' })]);
    const saver = reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4: '2222', runningBalanceOf: null }, { institutionName: 'Monzo' });
    const text = 'Your new Saver. Nominated account 55551111.';
    expect(draftOf(saver, text).sections[0]!.target).toEqual({ mode: 'skip' });
  });

  it('an account it does not choose says nothing of the one beside it', async () => {
    await record();
    await store.setAccounts([...store.accounts, acct('gia', 'gia', { name: 'GIA', institutionId: 'vanguard', last4: '9999' })]);
    const both = (last4: string) =>
      ExtractionSchema.parse({ documentType: 'transactions_screenshot', accounts: [{ accountName: 'ISA', accountType: 'stocks_isa', last4, transactions: rows, currency: 'GBP' }, { accountName: 'GIA', closingBalance: 10, balanceDate: '2026-05-01', currency: 'GBP' }] });
    // With its number printed, the ISA says the other is at Vanguard too.
    expect(draftOf(both('8321')).sections[1]!.target).toEqual({ mode: 'existing', accountId: 'gia' });
    const unsure = draftOf(both('4321'), 'No number here').sections;
    expect(unsure[0]!.target).toEqual({ mode: 'skip' });
    expect(unsure[1]!.target).not.toEqual({ mode: 'existing', accountId: 'gia' });
  });

  it('a reading that gives no number does not settle the other’s', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' })]);
    const saver = (last4: string | null) => reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4, runningBalanceOf: null }, { institutionName: 'Monzo' });
    const text = 'Your Saver';
    expect(draftOf(saver(null), text).sections[0]!.target).toEqual({ mode: 'existing', accountId: 'saver' });
    const kept = draftOf(saver(null), text, { otherReadings: { other: saver('2222') } });
    expect(kept.sections[0]).toMatchObject({ target: { mode: 'skip' }, numberNotPrinted: '2222' });
    // One that is printed does.
    const settled = draftOf(saver('1111'), 'Saver 55551111', { otherReadings: { other: saver('2222') } });
    expect(settled.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'saver' });
    expect(settled.sections[0]!.numberNotPrinted).toBeUndefined();
    // But the two readings disagree, so it is held; with one number missing they do not.
    const names = { first: 'One', second: 'Two' };
    expect(compareReadings(draftOf(saver('2222'), text), settled, names).disagreements).toContainEqual(expect.stringMatching(/account number ending: One read 2222, Two 1111/));
    expect(compareReadings(draftOf(saver(null), text), settled, names).disagreements).toEqual([]);
  });

  it('nor for a tax figure: the pension it was uploaded to is not given it', async () => {
    await store.setAccounts([acct('pension', 'sipp', { name: 'Pension', institutionId: 'vanguard', last4: '1111' })]);
    const statement = (accountLast4: string | null) =>
      ExtractionSchema.parse({ documentType: 'pension_statement', institutionName: 'Vanguard', accounts: [], figures: [{ kind: 'pension_contribution_employee', label: 'Paid in', amount: 100, taxYear: '2025-26', accountLast4 }] });
    const ctx = { hintAccountId: 'pension' };
    expect(draftOf(statement(null), 'A statement', ctx).figures[0]!.accountId).toBe('pension');
    const kept = draftOf(statement(null), 'A statement', { ...ctx, otherReadings: { other: statement('2222') } });
    expect(kept.figures[0]).toMatchObject({ numberNotPrinted: '2222' });
    expect(kept.figures[0]!.accountId).toBeUndefined();
  });

  it('makes no clean copy "nothing new"', () => {
    const clean = draftOf(reading({ last4: '8321' }));
    const doubtful = draftOf(reading({ last4: '8321' }), 'No number here');
    expect(doubtful.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'isa' });
    const other = { ...pending(doubtful), id: 'imp_20260502_110000_bbbb', createdAt: '2026-05-02T11:00:00+00:00' };
    expect(assessNovelty([pending(clean), other], store).size).toBe(0);
  });

  it('a document read again offers nothing when it went to more than one account', async () => {
    await store.setAccounts([acct('old', 'savings'), acct('new', 'savings')]);
    const draft = draftOf(reading(), 'No number here');
    const went = (...ids: string[]): ImportRecord => ({ ...pending(draft), status: 'committed', result: { accountIds: ids, accountsCreated: [], transactionsAdded: 0, transactionsSkipped: 0, balancesAdded: 0, holdingsAdded: 0, figuresAdded: 0, sections: ids.map((accountId, i) => ({ key: `s${i}`, accountId })) } });
    const both = compareReading(store, went('old', 'new'), draft);
    expect(both.sections).toEqual([]);
    expect(both.notes.join()).toMatch(/ending 4321.*more than one account/);
    // With one, it is known.
    const one = compareReading(store, went('old'), draft);
    expect(one.sections[0]!.accountId).toBe('old');
    expect(one.notes.join()).toMatch(/ending 4321/);
  });

  it('marks a draft made before when only the other reading, or a tax figure, is in doubt', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' })]);
    const before = { store, document: doc, uploadedOn: '2026-05-02' };
    const saver = (last4: string | null) => reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4, runningBalanceOf: null }, { institutionName: 'Monzo' });
    const old = buildDraft(saver(null), before);
    expect(old.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'saver' });
    expect(markNotPrinted(old, 'Your Saver', saver(null), { other: saver('2222') }).sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'saver' }, numberNotPrinted: '2222' });
    // Not when nothing is in doubt, and not twice.
    expect(markNotPrinted(old, 'Your Saver', saver(null), { other: saver(null) })).toBe(old);
    const once = markNotPrinted(old, 'Your Saver', saver(null), { other: saver('2222') });
    expect(markNotPrinted(once, 'Your Saver', saver(null), { other: saver('2222') })).toBe(once);
    // Only the account in doubt, of two.
    const two = (last4: string) => ExtractionSchema.parse({ ...saver(null), accounts: [{ ...saver('1111').accounts[0]!, last4: null }, { ...saver(last4).accounts[0]!, accountName: 'Pot' }] });
    const marked = markNotPrinted(buildDraft(two('2222'), before), 'Your Saver', two('2222'));
    expect(marked.sections.map((s) => s.numberNotPrinted)).toEqual([undefined, '2222']);

    const figure = ExtractionSchema.parse({ documentType: 'interest_certificate', accounts: [], figures: [{ kind: 'interest_paid', label: 'Interest', amount: 5, taxYear: '2025/26', accountLast4: '1111' }] });
    const oldFigure = buildDraft(figure, before);
    expect(oldFigure.figures[0]!.accountId).toBe('saver');
    expect(draftIsClean(oldFigure).clean).toBe(true);
    const held = markNotPrinted(oldFigure, 'A certificate', figure);
    // Its account came from the number, and the page does not show it.
    expect(held.figures[0]).toMatchObject({ numberNotPrinted: '1111' });
    expect(held.figures[0]!.accountId).toBeUndefined();
    expect(held.notes.filter((n) => /read as ending 1111/.test(n))).toHaveLength(1);
    expect(draftIsClean(held).clean).toBe(false);
    const previouslyMarked = { ...oldFigure, figures: [{ ...oldFigure.figures[0]!, numberNotPrinted: '1111' }] };
    const migrated = markNotPrinted(previouslyMarked, undefined);
    expect(migrated.numbersInDoubt).toEqual(['1111']);
    expect(migrated.figures[0]!.accountId).toBeUndefined();
    expect(markNotPrinted(migrated, undefined)).toBe(migrated);
  });

  it('is never "nothing new" when the account is left for you to choose, or a figure looks recorded already', async () => {
    await store.setAccounts([]);
    const recorded = (d: Draft): Draft => ({ ...d, figures: d.figures.map((f) => ({ ...f, include: false, duplicateOf: 'fig_0123456789abcdef' })) });
    const figures = (accountLast4: string | null) => [{ kind: 'interest_paid', label: 'Interest', amount: 5, taxYear: '2025/26', payer: 'Vanguard', accountLast4 }];
    const section = recorded(draftOf(reading({ transactions: [], taxYearContributions: 100 }, { figures: figures(null) })));
    expect(section.sections[0]).toMatchObject({ target: { mode: 'skip' }, numberNotPrinted: '4321' });
    expect(assessNovelty([pending(section)], store).size).toBe(0);
    const only = (accountLast4: string | null) => recorded(draftOf(reading({}, { accounts: [], figures: figures(accountLast4) })));
    expect(assessNovelty([pending(only('4321'))], store).size).toBe(0);
    // With no doubt, a figure recorded already is nothing new, as before.
    expect(assessNovelty([pending(only(null))], store).size).toBe(1);
  });

  it('marks every part with no number, wherever a split put it, and holds the rest', async () => {
    await store.setAccounts([
      acct('old', 'savings', { name: 'Old saver', institutionId: 'monzo', last4: '8321', status: 'closed', closedOn: '2026-04-16' }),
      acct('new', 'savings', { name: 'New saver', institutionId: 'monzo', last4: '8321', openedOn: '2026-04-17', continues: { accountId: 'old', from: '2026-04-17' } }),
      acct('pot', 'current', { name: 'Pot', institutionId: 'monzo', last4: '1111' }),
    ]);
    const two = (last4: string | null) =>
      ExtractionSchema.parse({
        documentType: 'bank_statement',
        institutionName: 'Monzo',
        documentDate: '2026-05-02',
        accounts: [
          { institutionName: 'Monzo', accountType: 'savings', last4: '8321', currency: 'GBP', transactions: rows },
          { institutionName: 'Monzo', accountName: 'Pot', accountType: 'current', last4, currency: 'GBP', transactions: [{ date: '2026-04-15', amount: 3, description: 'Interest' }] },
        ],
      });
    const before = buildDraft(two(null), { store, document: doc, uploadedOn: '2026-05-02' });
    expect(before.sections.map((s) => [s.key, s.target])).toEqual([
      ['s0', { mode: 'existing', accountId: 'old' }],
      ['s1', { mode: 'existing', accountId: 'new' }],
      ['s2', { mode: 'existing', accountId: 'pot' }],
    ]);
    const marked = markNotPrinted(before, TEXT, two(null), { other: two('2222') });
    expect(marked.sections.map((s) => s.numberNotPrinted)).toEqual([undefined, undefined, '2222']);
    expect(marked.numbersInDoubt).toEqual(['2222']);
    expect(markNotPrinted(marked, TEXT, two(null), { other: two('2222') })).toBe(marked);
    // Drafted now, it is the same.
    const now = draftOf(two(null), TEXT, { otherReadings: { other: two('2222') } });
    expect(now.sections.map((s) => s.numberNotPrinted)).toEqual([undefined, undefined, '2222']);
    expect(markNotPrinted(now, TEXT, two(null), { other: two('2222') })).toBe(now);
  });

  it('a number only a reading set aside gave still holds the import, its copies and a new reading', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' }), acct('next', 'savings')]);
    const saver = reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4: null, runningBalanceOf: null }, { institutionName: 'Monzo' });
    const held = draftOf(saver, 'Your Saver', { otherReadings: { other: saver, aside: ['2222'] } });
    expect(held).toMatchObject({ numbersInDoubt: ['2222'], sections: [{ target: { mode: 'skip' }, numberNotPrinted: '2222' }] });
    expect(draftIsClean(held).reasons).toContain('the account number isn’t in the document’s own text');
    const clean = draftOf(saver, 'Your Saver');
    expect(assessNovelty([pending(clean), { ...pending(held), id: 'imp_20260502_110000_bbbb' }], store).size).toBe(0);
    const result = { accountIds: ['saver', 'next'], accountsCreated: [], transactionsAdded: 0, transactionsSkipped: 0, balancesAdded: 0, holdingsAdded: 0, figuresAdded: 0 };
    expect(compareReading(store, { ...pending(held), status: 'committed', result }, held).sections).toEqual([]);
  });

  it('a printed number that differs from another reading’s doubtful one does not clear it', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' }), acct('other', 'savings', { name: 'Other', institutionId: 'monzo', last4: '7777' })]);
    const figure = (accountLast4: string) => ExtractionSchema.parse({ documentType: 'interest_certificate', accounts: [], figures: [{ kind: 'interest_paid', label: 'Interest', amount: 5, taxYear: '2025/26', accountLast4 }] });
    const text = 'Interest on 55551111, paid to 55557777';
    const kept = draftOf(figure('1111'), text, { otherReadings: { other: figure('2222') } });
    expect(kept.figures[0]).toMatchObject({ accountId: 'saver' });
    expect(kept.numbersInDoubt).toEqual(['2222']);
    expect(draftIsClean(kept).clean).toBe(false);
    // Different printed numbers disagree even when one cannot be matched to a saved account.
    expect(compareReadings(draftOf(figure('7777'), text), draftOf(figure('1111'), text), { first: 'One', second: 'Two' }).disagreements).toEqual(['Interest: of another account in One']);
    const raw = { first: figure('6666'), second: figure('1111') };
    const unmatched = draftOf(raw.first, `${text}, and 55556666`);
    expect(unmatched.figures[0]!.accountId).toBeUndefined();
    expect(unmatched.numbersInDoubt).toBeUndefined();
    expect(compareReadings(unmatched, draftOf(raw.second, text), { first: 'One', second: 'Two' }, raw).disagreements).toEqual(['Interest: of another account in One']);
  });

  it('a tax figure in doubt that looks recorded already is held too, not archived unseen', () => {
    const draft = draftOf(reading({}, { accounts: [], figures: [{ kind: 'interest_paid', label: 'Interest', amount: 5, taxYear: '2025/26', accountLast4: '4321' }, { kind: 'interest_paid', label: 'More interest', amount: 6, taxYear: '2025/26', accountLast4: '4321' }] }));
    const recorded: Draft = { ...draft, figures: draft.figures.map((f) => ({ ...f, include: false, duplicateOf: 'fig_0123456789abcdef' })) };
    expect(draftIsClean(recorded).clean).toBe(false);
    expect(assessNovelty([pending(recorded)], store).size).toBe(0);
    // Said once, however many there are.
    expect(draft.notes.filter((n) => /ending 4321/.test(n))).toHaveLength(1);
  });

  it('holds nothing when there is nothing to record, or only an empty list', () => {
    const form = draftOf(reading({ transactions: [], last4: '4321' }, { nothingToRecord: 'A form.' }), 'A form with a box for your number');
    expect(form.sections).toEqual([]);
    expect(form.numbersInDoubt).toBeUndefined();
    expect(assessNovelty([pending(form)], store).size).toBe(1);
  });

  it('marks a draft made before, keeping your account and changes', () => {
    const before = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' });
    const mine: Draft = { ...before, sections: [{ ...before.sections[0]!, target: { mode: 'existing', accountId: 'isa' }, transactions: before.sections[0]!.transactions.map((t) => ({ ...t, include: false })) }] };
    const marked = markNotPrinted(mine, TEXT).sections[0]!;
    expect(marked).toMatchObject({ target: { mode: 'existing', accountId: 'isa' }, numberNotPrinted: '4321' });
    expect(marked.detected.last4).toBeUndefined();
    expect(marked.transactions.every((t) => !t.include)).toBe(true);
    // A new account proposed with it loses it; nothing else changes, and one that is printed is left.
    const proposed = markNotPrinted(before, TEXT).sections[0]!.target;
    expect(proposed).toMatchObject({ mode: 'new' });
    expect(JSON.stringify(proposed)).not.toMatch(/"last4"/);
    const right = draftOf(reading({ last4: '8321' }));
    expect(markNotPrinted(right, TEXT)).toBe(right);
    expect(markNotPrinted(mine, undefined)).toBe(mine);
  });

  it('a right number the text does not print (in a picture, or written in) still finds its account, held for a look', () => {
    const s = draftOf(reading({ last4: '8321', accountType: 'stocks_isa' }), 'A form with a box for your number').sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.numberNotPrinted).toBe('8321');
  });

  it('the account it was uploaded to is still the one', () => {
    const s = draftOf(reading(), 'No number here', { hintAccountId: 'isa' }).sections[0]!;
    expect(s.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(s.numberNotPrinted).toBe('4321');
  });

  it('a printed number of another account still rules yours out', async () => {
    await record();
    const s = draftOf(reading({ last4: '7777' }), TEXT.replace('8321', '7777')).sections[0]!;
    expect(s.target.mode).toBe('new');
    expect(s.numberNotPrinted).toBeUndefined();
  });

  it('with no text to check against (a picture, a scan), it is as before', async () => {
    await record();
    // Not draftOf(): its default would stand in for no text.
    const s = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' }).sections[0]!;
    expect(s.target.mode).toBe('new');
    expect(s.detected.last4).toBe('4321');
    expect(s.numberNotPrinted).toBeUndefined();
  });

  it('does not split a statement between linked accounts by it', async () => {
    await store.setAccounts([acct('old', 'savings', { name: 'Old saver', institutionId: 'monzo', last4: '4321', status: 'closed', closedOn: '2026-04-16' }), acct('new', 'savings', { name: 'New saver', institutionId: 'monzo', last4: '4321', openedOn: '2026-04-17', continues: { accountId: 'old', from: '2026-04-17' } })]);
    const saver = reading({ institutionName: 'Monzo', accountName: null, runningBalanceOf: null }, { institutionName: 'Monzo' });
    expect(draftOf(saver, TEXT.replace('8321', '4321')).sections.map((s) => s.target)).toEqual([{ mode: 'existing', accountId: 'old' }, { mode: 'existing', accountId: 'new' }]);
    const unsure = draftOf(saver);
    expect(unsure.sections).toHaveLength(1);
    expect(unsure.sections[0]!.numberNotPrinted).toBe('4321');
  });

  it('a tax figure is not given to an account by it, and is held for a look', () => {
    const figures = (accountLast4: string) => reading({ transactions: [] }, { accounts: [], figures: [{ kind: 'interest_paid', label: 'Interest', amount: 12.5, taxYear: '2025-26', payer: 'Vanguard', accountLast4 }] });
    const right = draftOf(figures('8321'));
    expect(right.figures[0]!.accountId).toBe('isa');
    expect(draftIsClean(right).reasons).toEqual([]);
    const unsure = draftOf(figures('4321'));
    expect(unsure.figures[0]).toMatchObject({ numberNotPrinted: '4321' });
    expect(unsure.figures[0]!.accountId).toBeUndefined();
    expect(unsure.numbersInDoubt).toEqual(['4321']);
    expect(unsure.notes.join()).toMatch(/read as ending 4321 isn’t in the document’s own text/);
    expect(draftIsClean(unsure).reasons.join()).toMatch(/account number/);
  });

  it('a draft you changed before is marked when the app starts, and no account learns its number', async () => {
    await store.setAccounts([acct('isa', 'stocks_isa', { name: 'Example ISA', institutionId: 'vanguard' })]);
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    const before = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' });
    const mine: Draft = { ...before, sections: [{ ...before.sections[0]!, target: { mode: 'existing', accountId: 'isa' } }] };
    const waiting: ImportRecord = { ...pending(mine), draftEditedAt: stamp, extraction: { warnings: [], engine: 'claude-cli', raw: reading() } };
    await work.saveFile(doc, textPdf(PAGE));
    await work.saveRecord(waiting);
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const now = svc.getPending(waiting.id)!;
    expect(now.draft!.sections[0]).toMatchObject({ target: { mode: 'existing', accountId: 'isa' }, numberNotPrinted: '4321' });
    expect(now.draftEditedAt).toBe(stamp);
    // A quick commit from a page opened before is refused; so is learning the number from its draft.
    await expect(svc.commit(waiting.id)).rejects.toThrow(/check the account.*review page/);
    const unticked: Draft = { ...mine, sections: [{ ...mine.sections[0]!, transactions: mine.sections[0]!.transactions.map((x, n) => ({ ...x, include: n === 0 })) }] };
    await expect(svc.commit(waiting.id, unticked)).rejects.toThrow(/now marked: check the account, then commit it again/);
    expect(store.transactions('isa')).toEqual([]);
    // The marked draft has your changes, and committing it is your answer.
    const shown = svc.getPending(waiting.id)!.draft!;
    expect(shown.numbersInDoubt).toEqual(['4321']);
    expect(shown.sections[0]!.transactions.map((x) => x.include)).toEqual([true, false]);
    await svc.commit(waiting.id, shown);
    expect(store.transactions('isa')).toHaveLength(1);
    expect(store.account('isa')!.last4).toBeUndefined();
  });

  it('a check by a second reading that gives no number keeps the doubt, now and when drafted again', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' })]);
    const saver = (last4: string | null) => reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4, runningBalanceOf: null }, { institutionName: 'Monzo' });
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    await work.saveFile(doc, textPdf(PAGE));
    await work.saveRecord({ ...pending(draftOf(saver('2222'))), extraction: { warnings: [], engine: 'claude-cli', raw: saver('2222') } });
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const record = svc.getPending('imp_20260502_120000_aaaa')!;
    const choice = { engine: 'claude-cli', model: 'claude-sonnet-5-5', fallback: false, claudeFor: [] };
    const result = (extraction: unknown) => ({ extraction, warnings: [], model: 'claude-sonnet-5-5', durationMs: 1 });
    type Verified = { draft: Draft; result: { extraction: ImportRecord['extraction']['raw'] }; alternative: ImportRecord['extraction']['raw']; verification: NonNullable<ImportRecord['extraction']['verification']> };
    const verify = (svc as unknown as { verifyReading: (r: ImportRecord, first: unknown, opts: unknown) => Promise<Verified> }).verifyReading.bind(svc);
    const checked = await verify(record, result(saver('2222')), { read: choice, check: choice, readWith: () => Promise.resolve(result(saver(null))) });
    expect(checked.verification.kept).toBe('second');
    expect(checked.draft.sections[0]).toMatchObject({ target: { mode: 'skip' }, numberNotPrinted: '2222' });
    record.extraction = { ...record.extraction, raw: checked.result.extraction, alternative: checked.alternative, verification: checked.verification };
    const again = await svc.refreshDraft(record.id);
    expect(again.draft!.sections[0]).toMatchObject({ target: { mode: 'skip' }, numberNotPrinted: '2222' });
    expect(svc.readiness(again).ready).toBe(false);
  });

  it('a number only a reading set aside gave is kept with the import, so it is still held after a restart', async () => {
    await store.setAccounts([acct('saver', 'savings', { name: 'Saver', institutionId: 'monzo', last4: '1111' })]);
    const saver = reading({ institutionName: 'Monzo', accountName: 'Saver', accountType: 'savings', last4: null, runningBalanceOf: null }, { institutionName: 'Monzo' });
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    await work.saveFile(doc, textPdf(PAGE));
    const verification = { method: 'second-reading' as const, firstModel: 'a', secondModel: 'b', reasons: [], disagreements: [], kept: 'second' as const, numbersInDoubt: ['2222'] };
    // A printed number on the reading kept, so its text is looked at too.
    const withFigure = ExtractionSchema.parse({ ...saver, figures: [{ kind: 'interest_paid', label: 'Interest', amount: 5, taxYear: '2025/26', accountLast4: '8321' }] });
    for (const [n, extra] of [[1, {}], [2, { draftEditedAt: stamp }]] as const) {
      await work.saveRecord({ ...pending(buildDraft(withFigure, { store, document: doc, uploadedOn: '2026-05-02' })), id: `imp_20260502_12000${n}_aaaa`, ...extra, extraction: { warnings: [], engine: 'claude-cli', raw: withFigure, alternative: withFigure, verification } });
    }
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const [plain, edited] = [svc.getPending('imp_20260502_120001_aaaa')!, svc.getPending('imp_20260502_120002_aaaa')!];
    expect(plain.draft).toMatchObject({ numbersInDoubt: ['2222'], sections: [{ target: { mode: 'skip' }, numberNotPrinted: '2222' }] });
    // Changed by you: marked, with its account as it was.
    expect(edited.draft).toMatchObject({ numbersInDoubt: ['2222'], sections: [{ target: { mode: 'existing', accountId: 'saver' }, numberNotPrinted: '2222' }] });
    for (const r of [plain, edited]) expect(svc.readiness(r).ready).toBe(false);
    expect((await svc.commitReady()).committed).toEqual([]);
  });

  it.each(['accepted', 'rejected'] as const)('keeps the discarded reading’s doubt when the fallback is %s', async (outcome) => {
    const useFallback = outcome === 'accepted';
    // The fallback is the one Settings → Models has when it would run.
    await store.setSettings({ ...store.settings, models: { ...store.settings.models, tasks: { 'check-reading': { engine: 'inference', fallback: { engine: 'claude-cli', model: 'opus' } } } } });
    const first = reading({ last4: useFallback ? '2222' : '8321' });
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    await work.saveFile(doc, textPdf(PAGE));
    await work.saveRecord({ ...pending(draftOf(first)), extraction: { warnings: [], engine: 'inference', raw: first } });
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    const svc = new ImportService(store, config, work, undefined, new ModelRuntime(new ModelRegistry()));
    await svc.init();
    const record = svc.getPending('imp_20260502_120000_aaaa')!;
    const verifier = svc as unknown as {
      resolveUsableProvider: () => Promise<{ meta: { id: string; label: string; destinationKey: string } }>;
      verifyReading: (record: ImportRecord, first: EngineResult, options: { read: TaskChoice; check: TaskChoice; readWith: (choice: TaskChoice) => Promise<EngineResult> }) => Promise<{ draft: Draft; alternative: EngineResult['extraction']; result: EngineResult; verification: ImportRecord['extraction']['verification'] }>;
    };
    vi.spyOn(verifier, 'resolveUsableProvider').mockResolvedValue({ meta: { id: 'claude-cli', label: 'Claude', destinationKey: 'anthropic' } });
    const choice: TaskChoice = { engine: 'inference', model: 'vision-extract', thinking: true, effort: 'high', fallback: true, claudeFor: [] };
    const result = (extraction: EngineResult['extraction'], warnings: string[]): EngineResult => ({ extraction, warnings, durationMs: 1 });
    const primary = result(reading({ last4: null }), ['Primary check found a problem']);
    const fallback = useFallback ? result(reading({ last4: null }), []) : result(reading({ last4: '2222' }), ['Fallback found a problem', 'Another fallback problem']);
    const readWith = vi.fn().mockResolvedValueOnce(primary).mockResolvedValueOnce(fallback);
    const checked = await verifier.verifyReading(record, result(first, ['First reading found a problem']), { read: choice, check: choice, readWith });
    expect(readWith).toHaveBeenCalledTimes(2);
    expect(checked.verification?.byClaude ?? false).toBe(useFallback);
    expect(checked.result.extraction.accounts[0]!.last4).toBeNull();
    expect(checked.alternative.accounts[0]!.last4).toBe(useFallback ? null : '8321');
    expect(checked.verification?.numbersInDoubt).toEqual(['2222']);
    expect(checked.draft.numbersInDoubt).toEqual(['2222']);
  });

  it('an import whose only number in doubt is one a reading set aside gave is held after a restart, without its text', async () => {
    const saver = reading({ last4: null });
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    await work.saveFile(doc, textPdf(PAGE));
    const verification = { method: 'second-reading' as const, firstModel: 'a', secondModel: 'b', reasons: [], disagreements: [], kept: 'second' as const, numbersInDoubt: ['2222'] };
    await work.saveRecord({ ...pending(draftOf(saver)), extraction: { warnings: [], engine: 'claude-cli', raw: saver, alternative: saver, verification } });
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    expect(svc.getPending('imp_20260502_120000_aaaa')!.draft!.numbersInDoubt).toEqual(['2222']);
  });

  it('an import already waiting is checked when the app starts, with no model, and is never ready to commit', async () => {
    await record();
    const work = new WorkArea(path.join(dir, 'work'));
    await work.init();
    const before = buildDraft(reading(), { store, document: doc, uploadedOn: '2026-05-02' });
    const waiting: ImportRecord = { ...pending(before), extraction: { warnings: [], engine: 'claude-cli', raw: reading() } };
    expect(before.sections[0]!.target.mode).toBe('new');
    await work.saveFile(doc, textPdf(PAGE));
    await work.saveRecord(waiting);
    const svc = new ImportService(store, loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' }), work);
    await svc.init();
    const now = svc.getPending(waiting.id)!;
    expect(now.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'isa' });
    expect(svc.readiness(now)).toMatchObject({ ready: false, reasons: [expect.stringMatching(/account number/) as unknown] });
    expect((await svc.commitReady()).committed).toEqual([]);
    // You can still commit it once you have looked, and the account keeps its own number.
    await svc.commit(waiting.id, now.draft);
    expect(store.account('isa')!.last4).toBe('8321');
    expect(store.accounts).toHaveLength(1);
  });
});
