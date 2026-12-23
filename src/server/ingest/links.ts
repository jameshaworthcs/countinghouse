// Linking the two legs of a transfer while they wait for review (docs/INGESTION.md, "Linking
// transfers before commit").
//
// A row of a draft can be linked to a row of another import waiting for review (or of another
// account in the same one): a pending link, kept on both rows (`pendingLink`). When one of them is
// committed, the other's link becomes a link to the transaction it recorded (`transferMatch`), and
// when that one is committed too, the two are linked as a transfer, as any matched transfer is
// (./commit.ts). A row can also be linked to a recorded transaction directly, or unlinked from the
// one the draft found. The links are the server's: a draft saved from the review page keeps them as
// they are here (`keepLinks`), so linking from another import's page is never undone by it.

import type { DraftLinkView, LinkCandidate } from '../../shared/api';
import { sideOf } from '../../shared/accounts';
import { transferLegCategory, type Categoriser } from '../../shared/categorise';
import { diffDays } from '../../shared/dates';
import { descriptionKey } from '../../shared/merchants';
import { formatMoney, toMinor } from '../../shared/money';
import type { AccountType, Draft, DraftSection, DraftTransaction, ImportRecord } from '../../shared/schema';
import { categoriserFor } from '../categoriser';
import { rederive } from '../enrich';
import { StoreError, type Store, type TransactionUpdate } from '../store';

/** How far apart in days the two legs of a transfer may be dated to be offered as a pair. */
export const LINK_WINDOW_DAYS = 14;
/** Candidates offered of each kind, the nearest in date first. */
const MAX_CANDIDATES = 12;

export interface RowRef {
  importId: string;
  key: string;
}

export interface FoundRow {
  section: DraftSection;
  row: DraftTransaction;
}

export function findRow(draft: Draft | undefined, key: string): FoundRow | undefined {
  for (const section of draft?.sections ?? []) {
    const row = section.transactions.find((t) => t.key === key);
    if (row) return { section, row };
  }
  return undefined;
}

export interface SectionAccount {
  /** Unknown until commit for an account the import creates. */
  id?: string;
  type: AccountType;
  name: string;
  /** A company's own account (`Account.companyId`); an account the import creates is yours. */
  companyId?: string;
}

/** The account a section's rows go into, as far as it is known before commit. */
export function sectionAccount(store: Store, section: DraftSection): SectionAccount | undefined {
  const target = section.target;
  if (target.mode === 'existing') {
    const a = store.account(target.accountId);
    return a ? { id: a.id, type: a.type, name: a.name, ...(a.companyId ? { companyId: a.companyId } : {}) } : undefined;
  }
  if (target.mode === 'new') return { type: target.account.type, name: `${target.account.name} (new)` };
  return undefined;
}

/** Two accounts that are, or may be, the same: never the two legs of a transfer. */
export function sameAccount(a: SectionAccount, b: { id?: string | undefined }): boolean {
  return a.id !== undefined && a.id === b.id;
}

/** A row as one leg of a transfer with an account: its category (unless you chose one) and the other account. */
export function asTransferLeg(row: DraftTransaction, mine: SectionAccount, other: { id?: string | undefined; type: AccountType }): DraftTransaction {
  const out: DraftTransaction = { ...row };
  if (row.categorisedBy !== 'user') {
    out.category = transferLegCategory(mine.type, other.type, row.amount);
    out.categorisedBy = 'transfer';
    delete out.ruleId;
  }
  if (other.id) out.counterpartyAccountId = other.id;
  else delete out.counterpartyAccountId;
  return out;
}

/** `row` with no link of either kind, and your word that it has none. */
export function withoutLink(row: DraftTransaction): DraftTransaction {
  const { pendingLink: _p, transferMatch: _t, ...rest } = row;
  return { ...rest, transferMatchBy: 'user' };
}

/** `draft` with `row` (by key) replaced. */
export function replaceRow(draft: Draft, row: DraftTransaction): Draft {
  return { ...draft, sections: draft.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => (t.key === row.key ? row : t)) })) };
}

function copyLinks(from: DraftTransaction, to: DraftTransaction): DraftTransaction {
  const { pendingLink: _p, transferMatch: _t, transferMatchBy: _b, ...rest } = to;
  return {
    ...rest,
    ...(from.pendingLink ? { pendingLink: from.pendingLink } : {}),
    ...(from.transferMatch ? { transferMatch: from.transferMatch } : {}),
    ...(from.transferMatchBy ? { transferMatchBy: from.transferMatchBy } : {}),
  };
}

interface Amount {
  amount: number;
  currency: string;
}

/** The two legs of a transfer are one amount in one currency, one in and one out: they add up to nothing, to the penny. */
export function oppositeAmounts(a: Amount, b: Amount): boolean {
  return a.currency === b.currency && toMinor(a.amount) + toMinor(b.amount) === 0;
}

/** A row that is, or would be, one leg of a transfer, and the account it is in. */
export type Leg = Amount & { account: SectionAccount };

/** Why two accounts cannot be the two sides of a transfer, if they cannot: one account, or yours and a company's. */
export function notTwoSides(mine: SectionAccount, theirs: SectionAccount): string | undefined {
  if (sameAccount(mine, theirs)) return `both are in ${mine.name} now, and a transfer is between two accounts`;
  if (sideOf(mine) !== sideOf(theirs)) return `${mine.name} and ${theirs.name} are not on one side: a transfer links yours with yours, or one company’s with its own`;
  return undefined;
}

/** Why two rows cannot be the two legs of a transfer, if they cannot: their accounts, or their amounts. */
export function notATransfer(mine: Leg, theirs: Leg): string | undefined {
  const accounts = notTwoSides(mine.account, theirs.account);
  if (accounts || oppositeAmounts(mine, theirs)) return accounts;
  return `the other side is ${formatMoney(theirs.amount, { currency: theirs.currency })}, and the two legs of a transfer are the same amount in one currency, one in and one out`;
}

/** The recorded transactions rows of a draft are linked to by you. */
export function yourMatches(draft: Draft | undefined): Set<string> {
  return new Set((draft ? rowsOf(draft) : []).flatMap((t) => (t.transferMatch && t.transferMatchBy === 'user' ? [t.transferMatch] : [])));
}

/**
 * The legs of links that came to nothing, back to what the rules say of them. The first leg of a
 * linked pair is recorded with a transfer's category and the other account before the other leg is;
 * when that one never comes (its import is discarded, or it is unlinked, moved or changed), it is a
 * payment like any other. Not one in a transfer, nor one you have said something of (its category, or
 * that it is money with a company), nor any part of one within a company's lock.
 *
 * It writes to the data, so only what is yours alone to do calls it: committing, dismissing and
 * discarding an import. Never a change to a draft, which a token may make (tokens.ts).
 */
export async function restoreLegs(store: Store, ids: Iterable<string>, message: string): Promise<number> {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return 0;
  // Decided as it is written: a category you give one meanwhile is not written over.
  const updates = () => {
    const categoriser = categoriserFor(store);
    return wanted.flatMap((id) => restoredLeg(store, categoriser, id));
  };
  return (await store.updateTransactions(updates, message, { locked: 'leave' })).length;
}

function restoredLeg(store: Store, categoriser: Categoriser, id: string): TransactionUpdate[] {
  const t = store.transaction(id);
  if (!t || t.transferGroup || t.categorisedBy !== 'transfer' || t.company || t.companyLink?.rows.length || t.books?.setBy === 'user') return [];
  // A company's row is not categorised (enrich.ts, "Company accounts").
  const patch = store.account(t.accountId)?.companyId ? { category: undefined, categorisedBy: undefined, ruleId: undefined, counterpartyAccountId: undefined } : rederive(categoriser, t, ['type']);
  return Object.keys(patch).length ? [{ id, patch }] : [];
}

/** The draft an import's links are on: the one being reviewed, or, while it is read again, the one it had. */
export function linkedDraft(record: ImportRecord | undefined): Draft | undefined {
  return record?.draft ?? record?.previousDraft;
}

/** A row whose link (or whose having none) is your word. */
const yourLink = (t: DraftTransaction) => t.pendingLink !== undefined || t.transferMatchBy === 'user';

/** Does this draft have links of yours to keep when it is read again? */
export function hasYourLinks(draft: Draft): boolean {
  return draft.sections.some((s) => s.transactions.some(yourLink));
}

const rowsOf = (draft: Draft) => draft.sections.flatMap((s) => s.transactions);

/**
 * Where rows of `before` are in `after`, another reading of the same document: old key → new key,
 * for `keys`. A row's key is only its place in the reading, so a row found above it moves it on:
 * it is followed by what the payment is, its date, amount and words. Of identical rows, the first
 * is the first. Worded another way, it is the only row of that date and amount in both, or it is
 * not known to be the same payment and has no new key.
 */
export function followRows(before: Draft, after: Draft, keys: Iterable<string>): Map<string, string> {
  const wanted = new Set(keys);
  const [old, now] = [rowsOf(before), rowsOf(after)];
  const out = new Map<string, string>();
  const taken = new Set<string>();
  const money = (t: DraftTransaction) => `${t.date}|${toMinor(t.amount)}`;
  const passes: { by: (t: DraftTransaction) => string; alone?: true }[] = [
    { by: (t) => `${money(t)}|${t.description.trim()}` },
    { by: (t) => `${money(t)}|${descriptionKey(t.description)}` },
    { by: money, alone: true },
  ];
  for (const { by, alone } of passes) {
    for (const row of old) {
      if (!wanted.has(row.key) || out.has(row.key)) continue;
      const was = old.filter((t) => by(t) === by(row));
      const is = now.filter((t) => by(t) === by(row));
      if (!is.length || (alone && (was.length > 1 || is.length > 1))) continue;
      const nth = is[was.indexOf(row)];
      const found = nth && !taken.has(nth.key) ? nth : is.find((t) => !taken.has(t.key));
      if (!found) continue;
      out.set(row.key, found.key);
      taken.add(found.key);
    }
  }
  return out;
}

/** Every section and row of a draft, by its key: its place in the reading. */
export const placesOf = (draft: Draft) => draft.sections.flatMap((s) => [s.key, ...s.transactions.map((t) => `${s.key} ${t.key}`)]);

/** Refuse a draft with a section or row the import does not have (`server`, its draft from the same reading), or the same one twice. */
export function checkPlaces(server: Draft | undefined, draft: Draft): void {
  const places = placesOf(draft);
  const known = server && new Set(placesOf(server));
  const odd = places.filter((p, i) => (known && !known.has(p)) || places.indexOf(p) !== i);
  if (odd.length) throw new StoreError(`This draft has rows the import does not (${odd.slice(0, 3).join(', ')}${odd.length > 3 ? '…' : ''}), so it was not saved: open the import again and change it as it is now.`, 400);
}

/** A draft with no links of any kind: one that says it has them is not how a row is linked. */
const bareRow = ({ pendingLink: _p, transferMatch: _t, transferMatchBy: _b, ...row }: DraftTransaction): DraftTransaction => row;

/**
 * A draft sent by the review page (or a token), with each row's links as the server has them: they
 * change only by linking and unlinking, which can happen from the other import's page meanwhile. A
 * row the server does not have (`checkPlaces` refuses one) has none. In
 * a section moved to another account, a match the draft found itself was for the account it was in:
 * the one sent, found for the account chosen, is kept (commit checks it again).
 */
export function keepLinks(server: Draft | undefined, draft: Draft): Draft {
  if (!server) return { ...draft, sections: draft.sections.map((s) => ({ ...s, transactions: s.transactions.map(bareRow) })) };
  const rows = new Map(server.sections.flatMap((s) => s.transactions.map((t) => [t.key, { t, target: JSON.stringify(s.target) }] as const)));
  return {
    ...draft,
    sections: draft.sections.map((s) => ({
      ...s,
      transactions: s.transactions.map((t) => {
        const there = rows.get(t.key);
        if (!there) return bareRow(t);
        return there.target !== JSON.stringify(s.target) && !yourLink(there.t) && !yourLink(t) ? t : copyLinks(there.t, t);
      }),
    })),
  };
}

/**
 * A draft built again from its reading, or from another reading of the document, keeping the links
 * you made or took away (and the transfer categories they set) on the rows that are the same payment
 * (`followRows`). `moved` says where those rows, and those named in `pointedAt` (rows other imports
 * are linked to), are now: one that is not in it is no longer there.
 */
export function keepYourLinks(before: Draft | undefined, fresh: Draft, pointedAt: Iterable<string> = []): { draft: Draft; moved: Map<string, string> } {
  if (!before) return { draft: fresh, moved: new Map() };
  const yours = rowsOf(before).filter(yourLink);
  const moved = followRows(before, fresh, [...yours.map((t) => t.key), ...pointedAt]);
  if (!yours.length) return { draft: fresh, moved };
  const from = new Map(yours.flatMap((t) => (moved.has(t.key) ? [[moved.get(t.key)!, t] as const] : [])));
  const chosen = new Set(yours.flatMap((t) => (t.transferMatch ? [t.transferMatch] : [])));
  const draft = {
    ...fresh,
    sections: fresh.sections.map((s) => ({
      ...s,
      transactions: s.transactions.map((t) => {
        const was = from.get(t.key);
        if (!was) {
          // Not a match of its own for a transaction you linked to another row.
          if (t.transferMatch && chosen.has(t.transferMatch)) {
            const { transferMatch: _t, ...rest } = t;
            return rest;
          }
          return t;
        }
        const out = copyLinks(was, t);
        // Not over a category you gave the row since.
        if (was.categorisedBy === 'transfer' && t.categorisedBy !== 'user') {
          if (was.category) out.category = was.category;
          out.categorisedBy = 'transfer';
          delete out.ruleId;
        }
        if (was.counterpartyAccountId) out.counterpartyAccountId = was.counterpartyAccountId;
        return out;
      }),
    })),
  };
  return { draft, moved };
}

/**
 * A draft whose rows are from an earlier reading than the server's (you kept your changes when a new
 * reading came in): your links as the server has them now, on the same payments, and no others. A
 * row whose link is not among them is `unlinked`: the category and account the link gave it go too. So
 * is one matched by itself: which row of yours that was cannot be checked here, and commit finds it again.
 */
export function keepLinksAcross(server: Draft, draft: Draft, pointedAt: Iterable<string>, unlinked: (section: DraftSection, row: DraftTransaction) => DraftTransaction): { draft: Draft; moved: Map<string, string> } {
  const bare = (s: DraftSection, t: DraftTransaction): DraftTransaction => {
    return yourLink(t) || t.transferMatch ? bareRow(unlinked(s, t)) : t;
  };
  return keepYourLinks(server, { ...draft, sections: draft.sections.map((s) => ({ ...s, transactions: s.transactions.map((t) => bare(s, t)) })) }, pointedAt);
}

const days = (a: string, b: string) => Math.abs(diffDays(a, b));

/**
 * What a row could be linked to: rows of imports waiting for review, other accounts' rows of this
 * one, and recorded transactions, each for the opposite amount in another account, within
 * `LINK_WINDOW_DAYS`, the nearest first. Rows already recorded (duplicates), rows linked elsewhere
 * and transactions already in a transfer are left out.
 */
export function linkCandidates(store: Store, pending: readonly ImportRecord[], self: ImportRecord, key: string): LinkCandidate[] {
  const found = findRow(self.draft, key);
  if (!found) return [];
  const mine = sectionAccount(store, found.section);
  if (!mine) return [];
  const row = { amount: found.row.amount, currency: found.section.currency };
  const near = (date: string, amount: number, currency: string) => oppositeAmounts({ amount, currency }, row) && days(date, found.row.date) <= LINK_WINDOW_DAYS;
  const rows: LinkCandidate[] = [];
  for (const r of pending) {
    if (r.status !== 'review' || !r.draft) continue;
    for (const section of r.draft.sections) {
      if (r.id === self.id && section.key === found.section.key) continue;
      const theirs = sectionAccount(store, section);
      if (!theirs || sameAccount(mine, theirs) || sideOf(theirs) !== sideOf(mine)) continue;
      for (const t of section.transactions) {
        if (t.status === 'duplicate' || !near(t.date, t.amount, section.currency)) continue;
        if (t.pendingLink && !(t.pendingLink.importId === self.id && t.pendingLink.key === key)) continue;
        rows.push({ kind: 'pending', importId: r.id, key: t.key, fileName: r.document.fileName, accountName: theirs.name, date: t.date, amount: t.amount, description: t.payee ?? t.description, days: days(t.date, found.row.date), included: t.include });
      }
    }
  }
  const recorded: LinkCandidate[] = [];
  // Rows on its own side only: yours for a row of yours, its company's for a company's.
  for (const t of mine.id ? store.transactionsBeside(mine.id) : store.transactions()) {
    if (t.transferGroup || t.company || t.companyLink?.rows.length || t.books?.setBy === 'user' || !near(t.date, t.amount, t.currency) || sameAccount(mine, { id: t.accountId }) || t.id === found.row.duplicateOf) continue;
    recorded.push({ kind: 'recorded', transactionId: t.id, accountName: store.account(t.accountId)?.name ?? t.accountId, date: t.date, amount: t.amount, description: t.payee ?? t.description, days: days(t.date, found.row.date) });
  }
  const byNearest = (a: LinkCandidate, b: LinkCandidate) => a.days - b.days || a.date.localeCompare(b.date);
  return [...rows.sort(byNearest).slice(0, MAX_CANDIDATES), ...recorded.sort(byNearest).slice(0, MAX_CANDIDATES)];
}

/** What each linked row of a draft is linked to, for the review page. */
export function linkViews(store: Store, pending: ReadonlyMap<string, ImportRecord>, record: ImportRecord): Record<string, DraftLinkView> {
  const out: Record<string, DraftLinkView> = {};
  for (const section of record.draft?.sections ?? []) {
    for (const t of section.transactions) {
      if (t.pendingLink) {
        // Still there while the other import is read again: its links are kept for the new reading.
        const other = pending.get(t.pendingLink.importId);
        const found = findRow(linkedDraft(other), t.pendingLink.key);
        const account = found ? sectionAccount(store, found.section) : undefined;
        out[t.key] = found
          ? {
              kind: 'pending',
              by: 'user',
              importId: other!.id,
              key: found.row.key,
              fileName: other!.document.fileName,
              ...(account ? { accountName: account.name } : {}),
              date: found.row.date,
              amount: found.row.amount,
              description: found.row.payee ?? found.row.description,
              included: found.row.include,
            }
          : { kind: 'gone', by: 'user', importId: t.pendingLink.importId, key: t.pendingLink.key };
      } else if (t.transferMatch) {
        const tx = store.transaction(t.transferMatch);
        const by = t.transferMatchBy === 'user' ? 'user' : 'draft';
        out[t.key] = tx
          ? { kind: 'recorded', by, transactionId: tx.id, accountName: store.account(tx.accountId)?.name ?? tx.accountId, date: tx.date, amount: tx.amount, description: tx.payee ?? tx.description }
          : { kind: 'gone', by, transactionId: t.transferMatch };
      }
    }
  }
  return out;
}
