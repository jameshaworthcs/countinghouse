// A document uploaded to an account that fits but for its number (docs/INGESTION.md, "Uploaded to an
// account that fits but for its number"). All data here is invented.

import { afterEach, describe, expect, it } from 'vitest';
import { ExtractionSchema, type Account } from '../src/shared/schema';
import { acct, importing, type Importing } from './importing';

const PNG = (n: number) => Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from(`invented ${n}`)]);
const screen = (account: Record<string, unknown> = {}) => ExtractionSchema.parse({ documentType: 'account_overview_screenshot', institutionName: 'Example Card', accounts: [{ accountType: 'credit_card', last4: '5150', currency: 'GBP', closingBalance: 35, creditLimit: 2000, ...account }] });
const card = (extra: Partial<Account> = {}) => acct('card', 'credit_card', { name: 'Example Card', institutionId: 'example-card', last4: '4321', ...extra });

// With one card only, its being the only one is enough to file it there, as before.
const other = acct('other', 'credit_card', { name: 'Other card', last4: '8080' });

let app: Importing | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});
let n = 0;
const read = async (accounts: Account[], account: Record<string, unknown> = {}, hint: string | undefined = 'card', provider = 'Example Card') => {
  app = await importing(accounts, () => Promise.resolve({ ...screen(account), institutionName: provider }));
  // A provider of yours the catalogue does not know.
  await app.store.upsertInstitution({ id: 'example-card', name: 'Example Card', kind: 'card_issuer' });
  return app.upload('screen.png', PNG(n++), hint);
};

describe('a screen uploaded to an account that fits but for its number', () => {
  it('asks, and offers that account in one click: nothing is set up', async () => {
    const r = await read([card(), other]);
    const [s] = r.draft!.sections;
    expect(s).toMatchObject({ target: { mode: 'skip' }, suggestedAccountId: 'card', matchReason: 'It shows a number ending 5150, and your Example Card ends 4321. It may be that account with a new number, or another one: choose it' });
    expect(app!.svc.readiness(r).reasons).toContain('an account to choose or a section left out');
    expect((await app!.svc.commitReady()).committed).toEqual([]);

    // The click: the balance owed is that account's, which keeps the number it has.
    const moved = app!.svc.redraftSection({ ...s!, target: { mode: 'existing', accountId: 'card' } }, r.id);
    expect(moved).toMatchObject({ target: { mode: 'existing', accountId: 'card' }, balance: -35, recordBalance: true });
    expect(moved.suggestedAccountId).toBeUndefined();
    await app!.svc.commit(r.id, { ...r.draft!, sections: [moved] });
    expect(app!.store.accounts.map((a) => [a.id, a.last4])).toEqual([['card', '4321'], ['other', '8080']]);
    expect(app!.store.balances('card').map((b) => b.balance)).toEqual([-35]);
  });

  it('a real second card is a new account when you say so, and nothing of it goes to the first', async () => {
    const r = await read([card(), other]);
    expect(r.draft!.sections[0]!.target).toEqual({ mode: 'skip' });
    const second = app!.svc.redraftSection({ ...r.draft!.sections[0]!, target: { mode: 'new', account: { id: 'second', name: 'Second card', type: 'credit_card', currency: 'GBP', last4: '5150' } } }, r.id);
    await app!.svc.commit(r.id, { ...r.draft!, sections: [second] });
    expect(app!.store.accounts.map((a) => [a.id, a.last4])).toEqual([['card', '4321'], ['other', '8080'], ['second', '5150']]);
    expect([app!.store.balances('card').length, app!.store.balances('second').map((b) => b.balance)]).toEqual([0, [-35]]);
  });

  it('goes to another account of yours that has the number, and to its own with its own number or none', async () => {
    for (const [last4, to] of [['5150', 'second'], ['4321', 'card'], [null, 'card']] as const) {
      const r = await read([card(), acct('second', 'credit_card', { name: 'Example Card', institutionId: 'example-card', last4: '5150' })], { last4 });
      expect(r.draft!.sections[0]!.target, String(last4)).toEqual({ mode: 'existing', accountId: to });
      await app!.close();
    }
    app = undefined;
  });

  it('is a new account as before when more than the number differs, it was uploaded to none, or it gives tax figures', async () => {
    const figures = [{ kind: 'interest_paid', label: 'Interest', amount: 41.2, accountLast4: '5150' }];
    for (const [over, hint, provider, extra] of [[{ accountType: 'loan' }, 'card', 'Example Card', {}], [{}, 'card', 'Other Lender', {}], [{}, undefined, 'Example Card', {}], [{}, 'card', 'Example Card', { figures }]] as const) {
      app = await importing([card(), other], () => Promise.resolve(ExtractionSchema.parse({ ...screen(over), institutionName: provider, ...extra })));
      await app.store.upsertInstitution({ id: 'example-card', name: 'Example Card', kind: 'card_issuer' });
      const draft = (await app.upload('screen.png', PNG(n++), hint)).draft!;
      const [s] = draft.sections;
      expect(s!.target.mode, JSON.stringify([over, hint, provider])).toBe('new');
      expect(s!.suggestedAccountId).toBeUndefined();
      // The figure goes with the account it is drafted into.
      if (draft.figures.length) expect(draft.figures[0]!.accountId).toBe(s!.target.mode === 'new' ? s!.target.account.id : undefined);
      await app.close();
    }
    app = undefined;
  });
});
