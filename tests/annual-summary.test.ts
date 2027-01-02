// A year in review with totals and nothing to record, and a reading that found nothing at all
// (docs/INGESTION.md, "Annual summaries" and "Nothing read"). All data here is invented.

import { afterEach, describe, expect, it } from 'vitest';
import { transactionId } from '../src/server/ids';
import { summaryPeriod, summaryTotals } from '../src/server/ingest/annual-summary';
import { indexText } from '../src/server/ingest/pdf-grounding';
import { extractionJsonSchema, SYSTEM_PROMPT } from '../src/server/ingest/prompt';
import { assessReading } from '../src/server/ingest/verify';
import { ExtractionSchema, type Draft, type Extraction } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';
import { linedPdf } from './pdf';

const LINES = ['Example Card: your year in review', 'Your spending from 1 January 2025 to 31 December 2025', 'Groceries            £1,234.50', 'Travel                 £820.25', 'Total spent          £2,054.75', 'Total repayments     £2,000.00'];
const summary = (over: Record<string, unknown> = {}, account: Record<string, unknown> | null = {}): Extraction =>
  ExtractionSchema.parse({
    documentType: 'annual_summary',
    institutionName: 'Example Card',
    accounts: account ? [{ accountType: 'credit_card', last4: '4321', currency: 'GBP', periodStart: '2025-01-01', periodEnd: '2025-12-31', statedMoneyOut: 2054.75, statedMoneyIn: 2000, ...account }] : [],
    printed: [{ label: 'Total spent', value: '£2,054.75' }, { label: 'Total repayments', value: '£2,000.00' }, { section: 'By category', label: 'Travel', value: '£820.25' }],
    nothingToRecord: null,
    confidence: 'high',
    ...over,
  });

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
const card = () => acct('card', 'credit_card', { name: 'Example Card', last4: '4321' });
const spend = (date: string, amount: number, n = 0, accountId = 'card') => ({ id: transactionId(accountId, date, amount, `SHOP ${n}`, n), accountId, date, amount, currency: 'GBP', description: `SHOP ${n}`, source: {}, createdAt: '2026-01-01T00:00:00+00:00' });
const said = (draft: Draft) => draft.notes.find((n) => n.startsWith('Against'));

describe('an annual summary', () => {
  it('the reader is told what one is, and where its totals go', () => {
    expect(SYSTEM_PROMPT).toMatch(/Its documentType is annual_summary/);
    expect(SYSTEM_PROMPT).toMatch(/none of them is a transaction, a balance or a figure/);
    for (const everything of [false, true]) expect((extractionJsonSchema(everything) as { required: string[] }).required).toContain('printed');
  });

  it('is nothing new, dismissed in one go, though the reader left out what it is', async () => {
    app = await importing([card()], () => Promise.resolve(summary()));
    const r = await app.upload('year.pdf', linedPdf([LINES]));
    expect(r.draft).toMatchObject({ documentType: 'annual_summary', sections: [], nothingToRecord: 'An annual summary from Example Card for 1 Jan 2025 to 31 Dec 2025: totals only (£2,054.75 out and £2,000.00 in), with no list of payments and no balance.' });
    expect(app.svc.novelty().get(r.id)).toEqual({ reason: r.draft!.nothingToRecord, coveredBy: [] });
    expect((await app.svc.dismissNothingNew()).dismissed).toEqual([r.id]);
    expect(app.store.imports[0]).toMatchObject({ result: { nothingNew: r.draft!.nothingToRecord, transactionsAdded: 0 } });
    expect(app.store.transactions('card')).toEqual([]);
  });

  it('keeps the reader’s own words when it gives them', async () => {
    app = await importing([card()], () => Promise.resolve(summary({ nothingToRecord: 'A year in review of card spending for 2025.' })));
    expect((await app.upload('year.pdf', linedPdf([LINES]))).draft!.nothingToRecord).toBe('A year in review of card spending for 2025.');
  });

  it('says how its totals compare with what is recorded, and is no less dismissed for it', async () => {
    app = await importing([card()], () => Promise.resolve(summary()));
    await app.store.addTransactions([spend('2025-03-01', -2000), spend('2025-12-31', -54.75), spend('2025-06-01', 1999.5), spend('2024-12-31', -10), spend('2026-01-01', -10), { ...spend('2025-05-01', -7), pending: true }], 'test');
    const r = await app.upload('year.pdf', linedPdf([LINES]));
    expect(said(r.draft!)).toBe('Against Example Card from 1 Jan 2025 to 31 Dec 2025: its £2,054.75 out matches the 2 payments out recorded; it prints £2,000.00 in, and the 1 payment in recorded comes to £1,999.50.');
    // Its largest purchase is a payment recorded already: nothing it had no place for.
    expect(app.svc.novelty().has(r.id)).toBe(true);
    expect(app.svc.readiness(r, app.svc.novelty().get(r.id)).reasons).toEqual(['nothing new']);
  });

  it('records no rates or limit it prints, though its totals do not match, and a letter giving them still does', async () => {
    const terms = { creditLimit: 3000, terms: { rates: [{ applies: 'purchases', rate: 21.5, basis: 'simple', variable: true, label: 'Standard rate' }] } };
    let read = summary({}, terms);
    app = await importing([card()], () => Promise.resolve(read));
    const r = await app.upload('year.pdf', linedPdf([LINES]));
    expect(r.draft!.sections).toEqual([]);
    expect(r.draft!.notes).toContain('Example Card has no payments recorded from 1 Jan 2025 to 31 Dec 2025, the days it sums up.');
    expect(app.svc.readiness(r, app.svc.novelty().get(r.id)).reasons).toEqual(['nothing new']);
    await app.svc.dismissNothingNew();
    expect(app.store.terms('card')).toEqual([]);
    read = summary({ documentType: 'other', documentDate: '2026-01-05', printed: [] }, { ...terms, statedMoneyOut: null, statedMoneyIn: null });
    const letter = await app.upload('letter.pdf', linedPdf([['Example Card', 'Your new rate is 21.5%', 'Card ending 4321']]));
    expect(letter.draft!.sections).toHaveLength(1);
    expect(app.svc.novelty().has(letter.id)).toBe(false);
  });

  it('keeps the rates of one with no total: a letter called a summary by mistake', async () => {
    const letter = summary({ printed: [] }, { statedMoneyOut: null, statedMoneyIn: null, creditLimit: 3000, terms: { rates: [{ applies: 'purchases', rate: 24.9 }], minimumPayment: 25, paymentDue: '2026-02-01' } });
    app = await importing([card()], () => Promise.resolve(letter));
    const r = await app.upload('letter.pdf', linedPdf([['Example Card', 'Your new rate is 24.9%', 'Card ending 4321']]));
    expect(app.svc.novelty().has(r.id)).toBe(false);
    await app.svc.commit(r.id);
    expect(app.store.terms('card')).toMatchObject([{ limit: 3000, minimumPayment: 25, rates: [{ rate: 24.9 }] }]);
  });

  it('takes its period and totals from what it prints when its account has none', () => {
    const e = summary({ printed: [{ label: 'Period', value: '1 January 2025 – 31 December 2025' }, { section: 'Totals', label: 'Money out', value: '£10.00' }, { section: 'Totals', label: 'Money in', value: '£4.00' }] }, null);
    expect([summaryPeriod(e), summaryTotals(e)]).toEqual([{ from: '2025-01-01', to: '2025-12-31' }, { out: 10, in: 4 }]);
    expect(summaryPeriod(summary({ printed: [], nothingToRecord: 'A year in review for 2025.' }, null))).toEqual({ from: '2025-01-01', to: '2025-12-31' });
    // Two years, or two totals, say neither.
    expect(summaryPeriod(summary({ printed: [], nothingToRecord: 'Spending in 2025 against 2024.' }, null))).toBeUndefined();
    expect(summaryTotals(summary({ printed: [{ label: 'Total spent 2025', value: '£10.00' }, { label: 'Total spent 2024', value: '£9.00' }] }, null))).toEqual({});
  });

  it('is not one when it gives something to record: a balance, a payment, interest', async () => {
    app = await importing([card()], () => Promise.resolve(summary({}, { closingBalance: -54.75, balanceDate: '2025-12-31' })));
    const r = await app.upload('year.pdf', linedPdf([LINES]));
    expect(r.draft!.nothingToRecord).toBeUndefined();
    expect(r.draft!.sections[0]).toMatchObject({ balance: -54.75 });
    expect(app.svc.novelty().size).toBe(0);
  });

  it('is read once only when its text shows totals and nothing else', () => {
    const draft = { documentType: 'annual_summary', sections: [], figures: [], notes: [], nothingToRecord: 'A year in review.' } as Draft;
    const unconfirmed = (d: Draft, totalsOnly: boolean | undefined) => assessReading(d, { accountTypeOf: () => undefined, latest: '2026-01-05', warnings: [], text: totalsOnly === undefined ? undefined : { rowsInFull: new Set(), totalsOnly } }).unconfirmed;
    expect(unconfirmed(draft, true)).toEqual([]);
    // A scan, or rows or a balance in its text that the reading does not have.
    for (const t of [false, undefined]) expect(unconfirmed(draft, t)).toEqual(['Nothing to record']);
    expect(unconfirmed({ ...draft, documentType: 'other' }, true)).toEqual(['Nothing to record']);
    expect(indexText(`${LINES.join('\n')}\n\f`).searchable).toBe(true);
  });
});

describe('a reading that found nothing, and does not say what the document is', () => {
  const nothing = (over: Record<string, unknown> = {}) => ExtractionSchema.parse({ documentType: 'other', confidence: 'medium', ...over });

  it('has a place to choose the account and enter its balance, and never goes by itself', async () => {
    app = await importing([acct('everyday', 'current'), acct('saver', 'savings')], () => Promise.resolve(nothing({ documentDate: '2026-09-30' })));
    const r = await app.upload('letter.pdf', linedPdf([['A letter']]));
    const [s] = r.draft!.sections;
    expect(s).toMatchObject({ key: 's0', nothingRead: true, target: { mode: 'skip' }, recordBalance: true, balanceDate: '2026-09-30', balanceDateSource: 'document', transactions: [] });
    expect(s!.balance).toBeUndefined();
    expect(app.svc.readiness(r)).toEqual({ ready: false, reasons: ['an account to choose or a section left out', 'nothing extracted'] });
    expect(app.svc.novelty().size).toBe(0);
    // The account chosen first, then its balance: kept when the account is changed, and yours once recorded.
    const chosen = app.svc.redraftSection({ ...s!, target: { mode: 'existing', accountId: 'everyday' } }, r.id);
    expect(chosen).toMatchObject({ target: { mode: 'existing', accountId: 'everyday' }, recordBalance: true });
    const moved = app.svc.redraftSection({ ...chosen, balance: 512.34, balanceSetBy: 'user', target: { mode: 'existing', accountId: 'saver' } }, r.id);
    expect(moved).toMatchObject({ balance: 512.34, recordBalance: true });
    await app.svc.commit(r.id, { ...r.draft!, sections: [moved] });
    expect(app.store.balances('saver').map((b) => [b.date, b.balance, b.enteredBy])).toEqual([['2026-09-30', 512.34, 'user']]);
  });

  it('uploaded to an account, is that one’s; left as it is, it is not committed with the rest', async () => {
    app = await importing([acct('everyday', 'current')], () => Promise.resolve(nothing()));
    const r = await app.upload('letter.pdf', linedPdf([['A letter']]), 'everyday');
    expect(r.draft!.sections[0]!.target).toEqual({ mode: 'existing', accountId: 'everyday' });
    expect(app.svc.readiness(r).reasons).toContain('nothing extracted');
    expect((await app.svc.commitReady()).committed).toEqual([]);
  });

  it('names the account the document does, and sets none up', async () => {
    app = await importing([card()], () => Promise.resolve(nothing({ accounts: [{ institutionName: 'Example Bank', accountName: 'Bonus Saver', accountType: 'savings' }] })));
    const r = await app.upload('letter.pdf', linedPdf([['A letter']]));
    expect(r.draft!.sections).toEqual([expect.objectContaining({ nothingRead: true, target: { mode: 'skip' }, detected: expect.objectContaining({ accountName: 'Bonus Saver' }) as unknown })]);
  });

  it('one that says what it is has nothing to fill in', async () => {
    app = await importing([card()], () => Promise.resolve(nothing({ nothingToRecord: 'A settings screen.' })));
    expect((await app.upload('letter.pdf', linedPdf([['A letter']]))).draft!.sections).toEqual([]);
  });
});
