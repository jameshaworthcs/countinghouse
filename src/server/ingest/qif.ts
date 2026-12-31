// QIF (Quicken Interchange Format). Dates are ambiguous (US vs UK order), so the whole file is
// inspected first and the order that most of the dates that can only be read one way say wins, preferring UK day-first.

import { parseFlexibleDate, type DateOrder } from '../../shared/dates';
import { currencyMarked, fromMinor, parseAmount, toMinor } from '../../shared/money';
import { ExtractionSchema, type AccountType, type ExtractedTransaction, type Extraction } from '../../shared/schema';

export const QIF_ENGINE_VERSION = 'qif-6';

interface QifRecord {
  fields: Record<string, string>;
  index: number;
  /** The next record started with no "^" before it: which fields are whose is not certain. */
  unended?: true;
}

/** The records under one account's `!Type` headers. */
interface QifSection {
  name: string | null;
  type: string;
  records: QifRecord[];
}

/** Headers of lists a program keeps beside its accounts: no transactions are under them. */
const QIF_LISTS = /^!Type:(Cat|Class|Memorized|Security|Prices|Budget|InvItem|Template|Tag|Payee)/i;

function normaliseQifDate(s: string): string {
  // Quicken writes 26/9'06 or 9/26'06 for years 2000+.
  return s.replace(/'\s*(\d{1,2})$/, (_m, y: string) => `/20${y.padStart(2, '0')}`).replace(/\s+/g, '');
}

/** One order for the whole file, never one a row: as `detectDateOrder` (shared/dates.ts), but only a real day counts. */
function detectOrder(dates: string[]): { order: DateOrder; ambiguous: boolean; conflicts: number } {
  let dayFirst = 0;
  let monthFirst = 0;
  for (const d of dates) {
    const dmy = parseFlexibleDate(d, 'DMY');
    const mdy = parseFlexibleDate(d, 'MDY');
    if (!dmy && !mdy) continue; // A skipped record tells us nothing about the date order.
    if (!mdy) dayFirst++;
    if (!dmy) monthFirst++;
  }
  const order = monthFirst > dayFirst ? 'MDY' : 'DMY';
  return { order, ambiguous: !dayFirst && !monthFirst, conflicts: order === 'MDY' ? dayFirst : monthFirst };
}

/** The kinds of account a QIF file has: an investment account has several names, and all its rows are "Invst". */
const QIF_KINDS: [kind: string, type: RegExp][] = [['bank', /^bank$/i], ['cash', /^cash$/i], ['card', /^ccard$/i], ['asset', /^oth ?a$/i], ['liability', /^oth ?l$/i], ['investment', /^(invst|port|mutual|401\(k\).*)$/i]];
const qifKind = (type: string | undefined) => QIF_KINDS.find(([, re]) => re.test(type ?? ''))?.[0];
/** Fields only a transaction has: payee, memo, cleared, split, address and second amount. */
const TRANSACTION_ONLY = /^[PMCSEAU]/;
/** Fields a record has once: another is the next record's. A split's (S, E, $, %) and an address's (A) repeat. */
const ONCE = /^[DTU]$/;
/** Fields that also say so when the record began with one, as every record in a file begins alike. */
const FIRST = /^[PNCLM]$/;

const qifAccountType = (type: string): AccountType => (/ccard/i.test(type) ? 'credit_card' : qifKind(type) === 'investment' ? 'gia' : 'current');

// Investment exports may give unsigned totals. The action says which way the cash moved.
function investmentCash(action: string, amount: number): number {
  if (/^(buy|cvrshrt|margint|miscexp|withdrw)x?$|^xout$/i.test(action)) return -Math.abs(amount);
  if (/^(sell|shtsell|div|int|intinc|cgshort|cgmid|cglong|miscinc|rtrncap|contrib|deposit)x?$|^xin$/i.test(action)) return Math.abs(amount);
  return amount;
}

/**
 * What an account opened with, as programs write it: its first record, with "Opening Balance" as the payee
 * and the account itself, in brackets, where a transfer names the other one. No money moved.
 */
const isOpening = (r: QifRecord) => /^opening balance$/i.test(r.fields.P?.trim() ?? '') && /^(\[.*\])?$/.test(r.fields.L ?? '');

/** `left`: takes the records left out as they could not be read, in words. */
export function parseQif(text: string, left: string[] = []): Extraction {
  const lines = text.split(/\r\n?|\n/);
  const sections: QifSection[] = [];
  // The account an `!Account` record names, until a `!Type` header or a transaction starts its rows.
  let account: { name: string | null; type: string | undefined } | undefined;
  const named: NonNullable<typeof account>[] = [];
  /** Account records under the `!Account` header being read: several are a list, and none is the next rows'. */
  let inBlock = 0;
  let reading: 'transactions' | 'account' | 'list' = 'transactions';
  let section: QifSection | undefined;
  let index = 0;
  let current: Record<string, string> = {};
  /** How many of each field `current` has, and its first: a split can have tens of thousands. */
  let seen = new Map<string, number>();
  let begins: string | undefined;
  const open = (type: string) => {
    // An account that says it is of another kind is not the one these rows are in.
    const [own, rows] = [qifKind(account?.type), qifKind(type)];
    const name = own && rows && own !== rows ? null : (account?.name ?? null);
    const same = sections.find((x) => x.name === name && x.type.toLowerCase() === type.toLowerCase());
    section = same ?? { name, type, records: [] };
    if (!same) sections.push(section);
    account = undefined;
  };
  // With no `!Type` header, an account's transactions follow its record under the same `!Account` header.
  const isAccount = (r: Record<string, string>) => {
    if (reading !== 'account' || Object.keys(r).some((k) => TRANSACTION_ONLY.test(k)) || parseAmount(r.T) !== null) return false;
    // The first is the account's own, whatever its description says; any other has to look like one.
    return inBlock === 0 || (r.T ? qifKind(r.T) !== undefined : Boolean(r.N) && !parseFlexibleDate(normaliseQifDate(r.D ?? '')));
  };
  const finish = (unended = false) => {
    if (Object.keys(current).length) {
      if (isAccount(current)) {
        const found = { name: current.N || null, type: current.T || undefined };
        named.push(found);
        account = ++inBlock === 1 ? found : undefined;
        section = undefined;
      } else if (reading !== 'list') {
        reading = 'transactions';
        if (!section) open(account?.type ?? 'Bank');
        section!.records.push({ fields: current, index, ...(unended ? { unended } : {}) });
      }
      index++;
    }
    current = {};
    seen = new Map();
    begins = undefined;
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.startsWith('!')) {
      finish();
      const type = /^!Type:(.+)$/i.exec(line)?.[1]!.trim();
      if (/^!Account/i.test(line)) {
        reading = 'account';
        inBlock = 0;
      } else if (/^!Clear:AutoSwitch/i.test(line)) {
        reading = 'transactions';
        account = section = undefined;
      } else if (QIF_LISTS.test(line)) reading = 'list';
      else if (type) {
        reading = 'transactions';
        // The same type again goes on with the account; another is an account of its own.
        if (account || section?.type.toLowerCase() !== type.toLowerCase()) open(type);
      }
      continue;
    }
    if (line.startsWith('^')) {
      finish();
      continue;
    }
    const code = line[0]!;
    const value = line.slice(1).trim();
    // With its "^" missing, a record would take in the next one, which would be lost unseen.
    if (reading !== 'list' && seen.has(code) && (ONCE.test(code) || (code === begins && FIRST.test(code)))) finish(true);
    begins ??= code;
    const n = (seen.get(code) ?? 0) + 1;
    seen.set(code, n);
    current[n > 1 ? `${code}${n}` : code] = value;
  }
  finish();
  // An account with nothing in it is left out, unless that is all the file has.
  const filled = sections.filter((x) => x.records.length);
  const listed = filled.length ? filled : [sections[0] ?? { name: named.length === 1 ? named[0]!.name : null, type: (named.length === 1 && named[0]!.type) || 'Bank', records: [] }];

  const dates = listed.flatMap((x) => x.records.map((r) => normaliseQifDate(r.fields.D ?? ''))).filter(Boolean);
  const { order, ambiguous, conflicts } = detectOrder(dates);
  const notes: string[] = [];
  if (ambiguous && order === 'DMY') notes.push('QIF dates were ambiguous; read as day/month/year (UK). Check a few dates in the review.');
  const [first, other] = order === 'DMY' ? ['day', 'month'] : ['month', 'day'];
  if (conflicts) notes.push(`The file’s dates are ${first} first, but ${conflicts === 1 ? 'one' : conflicts} can only be ${other} first: check the dates against the original.`);

  const read = listed.map((section) => {
    const txs: ExtractedTransaction[] = [];
    // The format has no field for a currency: only a mark on the amounts can say it.
    const marked = new Set(section.records.flatMap((r) => currencyMarked(r.fields.T ?? r.fields.U) ?? []));
    const currency = marked.size === 1 ? [...marked][0]! : null;
    if (marked.size > 1) notes.push(`Its amounts are marked in several currencies (${[...marked].join(', ')}): check them against the original.`);
    const investment = qifKind(section.type) === 'investment';
    let opening: { date: string; amount: number } | undefined;
    let whole = true;
    for (const [i, r] of section.records.entries()) {
      if (r.unended) {
        notes.push(`Record ${r.index + 1} has no end mark (^) before the next one starts; skipped`);
        left.push(`record ${r.index + 1}, with no end mark (^)`);
        whole = false;
        continue;
      }
      const action = r.fields.N ?? '';
      if (investment && /^(reinv.*|shrsin|shrsout|stksplit|grant|vest|expire|reminder)$/i.test(action)) continue;
      const written = normaliseQifDate(r.fields.D ?? '');
      const date = parseFlexibleDate(written, order);
      const amount = parseAmount(r.fields.T ?? r.fields.U);
      if (!date || amount === null) {
        const mixed = !date && parseFlexibleDate(written, order === 'DMY' ? 'MDY' : 'DMY');
        notes.push(`Record ${r.index + 1}: ${mixed ? `its date can only be ${other} first` : 'no readable date or amount'}; skipped`);
        left.push(`record ${r.index + 1}${mixed ? `, dated ${other} first in a ${first}-first file` : ''}`);
        whole = false;
        continue;
      }
      if (i === 0 && !investment && isOpening(r)) {
        opening = { date, amount };
        continue;
      }
      const payee = r.fields.P;
      const memo = r.fields.M;
      const description = payee && memo && !payee.toLowerCase().includes(memo.toLowerCase()) ? `${payee} · ${memo}` : (payee ?? memo ?? '(no description)');
      txs.push({
        date,
        description,
        amount: investment ? investmentCash(action, amount) : amount,
        balanceAfter: null,
        category: null,
        payee: payee ?? null,
        pending: false,
        currency,
        originalAmount: null,
        originalCurrency: null,
        transactionDate: null,
        time: null,
        sourceId: null,
        type: null,
        reference: r.fields.N ?? null,
        counterpartyName: null,
        merchantLocation: null,
        cardLast4: null,
        bankCategory: r.fields.L ?? null,
        fee: null,
        exchangeRate: null,
        raw: r.fields,
        attributes: null,
        merchant: null,
        row: r.index,
        uncertain: null,
      });
    }
    txs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return {
      accountName: section.name,
      accountType: qifAccountType(section.type),
      currency,
      periodStart: opening && !(txs[0] && txs[0].date < opening.date) ? opening.date : (txs[0]?.date ?? null),
      periodEnd: txs.at(-1)?.date ?? opening?.date ?? null,
      ...(opening ? { openingBalance: opening.amount } : {}),
      // The file prints no closing balance: it is what the account opened with and every row since, when all were read.
      ...(opening && whole ? { closingBalance: fromMinor(txs.reduce((sum, t) => sum + toMinor(t.amount), toMinor(opening.amount))), balanceDate: txs.at(-1)?.date ?? opening.date } : {}),
      transactions: txs,
    };
  });
  // One whose rows could all not be read is left out too, once they are in the notes.
  const withRows = read.filter((a) => a.transactions.length || a.openingBalance !== undefined);
  const accounts = withRows.length ? withRows : read.slice(0, 1);
  if (accounts.some((a) => a.accountType === 'gia')) notes.push('Investment QIF files are imported as cash movements only.');
  return ExtractionSchema.parse({
    documentType: accounts.every((a) => a.accountType === 'credit_card') ? 'credit_card_statement' : 'bank_statement',
    accounts,
    notes,
    confidence: ambiguous || conflicts ? 'medium' : 'high',
  });
}
