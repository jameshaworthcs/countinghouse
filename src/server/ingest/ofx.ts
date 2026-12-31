// OFX / QFX (1.x SGML and 2.x XML) bank and credit-card statements.

import { formatDate, parseFlexibleDate, zonedDateTime, type ISODate, type ZonedDateTime } from '../../shared/dates';
import { formatMoney, isMoney, parseAmount, roundMoney, toMinor } from '../../shared/money';
import { ExtractionSchema, type ExtractedAccount, type ExtractedTransaction, type Extraction } from '../../shared/schema';

export const OFX_ENGINE_VERSION = 'ofx-8';

interface Node {
  name: string;
  value?: string;
  children: Node[];
  /** Its opening tag has no final bracket. */
  unfinished?: true;
}

/** Tags open inside one another, at most. A statement needs about ten: far more are tags that were never closed. */
const MAX_DEPTH = 100;

/** Skip comments and protect literal text before reading tags and decoding entities. */
function statementText(text: string): string {
  const opener = /<!--|<!\[CDATA\[/g;
  const parts: string[] = [];
  const missing = new Set<string>();
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(text))) {
    const comment = match[0] === '<!--';
    const closer = comment ? '-->' : ']]>';
    // A truncated section stays as printed. Search the remaining text at most
    // once for each missing delimiter, even if more openers follow.
    if (missing.has(closer)) continue;
    const end = text.indexOf(closer, opener.lastIndex);
    if (end < 0) {
      missing.add(closer);
      continue;
    }
    parts.push(text.slice(start, match.index));
    if (!comment) parts.push(text.slice(opener.lastIndex, end).replaceAll('&', '&amp;').replaceAll('<', '&lt;'));
    start = end + closer.length;
    opener.lastIndex = start;
  }
  return parts.join('') + text.slice(start);
}

/** Tolerant OFX tree parser: handles unclosed SGML leaf tags and XML alike. */
export function parseOfxTree(text: string): Node {
  const xml = statementText(text);
  const body = xml.slice(Math.max(0, xml.search(/<OFX>/i)));
  const root: Node = { name: 'ROOT', children: [] };
  const stack: Node[] = [root];
  /** Where the open transaction is in the stack; 0 when none is. */
  let row = 0;
  // A tag without a final bracket ends at the next tag.
  const re = /<(\/?)([A-Za-z0-9._]+)[^<>]*(>?)([^<]*)/g;
  let m: RegExpExecArray | null;
  let lastLeaf: Node | null = null;
  while ((m = re.exec(body))) {
    const closing = m[1] === '/';
    const name = m[2]!.toUpperCase();
    const finished = m[3] === '>';
    const text = decodeEntities(m[4]!).trim();
    if (closing) {
      if (lastLeaf && lastLeaf.name === name) {
        lastLeaf = null;
        continue;
      }
      const idx = stack.map((n) => n.name).lastIndexOf(name);
      if (idx > 0) stack.length = idx;
      if (stack.length <= row) row = 0;
      lastLeaf = null;
      continue;
    }
    const transaction = name === 'STMTTRN';
    // Of unfinished opening tags only a transaction's counts, so that it can be said to be skipped.
    if (!finished && !transaction) continue;
    // Transactions never nest: one still open lost its closing tag, and must not take in those after it.
    if (transaction && row) {
      stack.length = row;
      row = 0;
    }
    const top = stack[stack.length - 1]!;
    if (text !== '') {
      const leaf: Node = { name, value: text, children: [] };
      top.children.push(leaf);
      lastLeaf = leaf;
    } else {
      const agg: Node = finished ? { name, children: [] } : { name, children: [], unfinished: true };
      if (stack.length > MAX_DEPTH) throw new Error(`This OFX file is damaged: more than ${MAX_DEPTH} of its tags are open inside one another, the last <${name.slice(0, 40)}>. Download it again.`);
      top.children.push(agg);
      if (transaction) row = stack.length;
      stack.push(agg);
      lastLeaf = null;
    }
  }
  return root;
}

/** An amount whose pence can be counted exactly. One past that is damaged, or was converted at a rate that is. */
const countable = (amount: number): boolean => isMoney(amount) && Number.isSafeInteger(toMinor(amount));

function ofxAmount(value: string | undefined): number | null {
  const amount = printedAmount(value);
  return amount !== null && countable(amount) ? amount : null;
}

function printedAmount(value: string | undefined): number | null {
  const text = value?.replace(/[−‒–—]/g, '-');
  // Keep ambiguous groups such as 1,234, but 0,125 is a fraction.
  if (!text || /^[+-]?[1-9]\d{0,2},\d{3}$/.test(text)) return parseAmount(text);
  if (/^[+-]?(?:\d*|\d{1,3}(?:\.\d{3})+),\d+$/.test(text)) {
    return parseAmount(Number(text.replaceAll('.', '').replace(',', '.')));
  }
  return parseAmount(text);
}

function ofxRate(value: string | undefined): number {
  if (!value) return NaN;
  // A single separator is decimal even in three-place rates such as 1.234.
  if (/^\+?[1-9]\d{0,2}(?:\.\d{3})+,\d+$/.test(value) || /^\+?[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(value)) {
    return Number(value.replaceAll('.', '').replace(',', '.'));
  }
  if (/^\+?[1-9]\d{0,2}(?:,\d{3})+\.\d+$/.test(value) || /^\+?[1-9]\d{0,2}(?:,\d{3}){2,}$/.test(value)) {
    return Number(value.replaceAll(',', ''));
  }
  return /^\+?(?:\d+(?:[.,]\d*)?|[.,]\d+)$/.test(value) ? Number(value.replace(',', '.')) : NaN;
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][\da-fA-F]+);/g, (original, key: string) => {
    if (!key.startsWith('#')) return entities[key]!;
    const n = /^#[xX]/.test(key) ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    // XML permits tab, line feed and carriage return below the space character.
    if ([9, 10, 13].includes(n) || (n >= 32 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff)) return String.fromCodePoint(n);
    return original;
  });
}

function find(node: Node, name: string): Node | undefined {
  for (const c of node.children) {
    if (c.name === name) return c;
    const deeper = find(c, name);
    if (deeper) return deeper;
  }
  return undefined;
}

function findAll(node: Node, name: string, out: Node[] = []): Node[] {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    else findAll(c, name, out);
  }
  return out;
}

function val(node: Node | undefined, name: string): string | undefined {
  if (!node) return undefined;
  return find(node, name)?.value;
}

function leaves(node: Node, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  for (const c of node.children) {
    const key = prefix ? `${prefix}.${c.name}` : c.name;
    if (c.value !== undefined) out[key] = c.value;
    else leaves(c, key, out);
  }
  return out;
}

function joinDesc(a?: string, b?: string): string {
  const x = a?.trim() ?? '';
  const y = b?.trim() ?? '';
  if (!x) return y;
  if (!y || x.toLowerCase().includes(y.toLowerCase())) return x;
  if (y.toLowerCase().includes(x.toLowerCase())) return y;
  return `${x} · ${y}`;
}

/** A payment's day, and when it was made if its time says the zone. */
interface Paid {
  date: ISODate;
  moment: ZonedDateTime | null;
}

/**
 * The last day a list or a balance is of. A stamp past the UK's midnight is of the UK's day when it takes in that
 * day's payments, and of the day written when they were made after it, or do not say when: a balance is what an
 * account held at the end of its day. The last second of a day (23:59) is of the day written with no payment to say.
 * `split`: it falls between payments of the UK's day, so it is what the account held at the end of neither.
 */
function lastDay(value: string | undefined, payments: readonly Paid[]): { day: ISODate | null; split?: ZonedDateTime['uk'] } {
  const at = zonedDateTime(value);
  if (!at || at.uk.date <= at.printed.date) return { day: parseFlexibleDate(value, 'YMD') };
  // A stamp with no seconds is of its whole minute.
  const until = at.uk.time.padEnd(8, ':59');
  const that = payments.filter((p) => p.date === at.uk.date);
  const before = that.filter((p) => p.moment && p.moment.uk.time.padEnd(8, ':00') <= until);
  const after = that.length > before.length;
  if (before.length && after) return { day: at.uk.date, split: at.uk };
  return { day: before.length || (!after && !at.printed.time.startsWith('23:59')) ? at.uk.date : at.printed.date };
}

/** `left`: takes the transactions left out as they could not be read, in words. `problems`: takes what else to look at before it is recorded. */
export function parseOfx(text: string, left: string[] = [], problems: string[] = []): Extraction {
  const tree = parseOfxTree(text);
  const org = val(tree, 'ORG') ?? null;
  const statements = [...findAll(tree, 'STMTRS'), ...findAll(tree, 'CCSTMTRS')];
  const accounts: ExtractedAccount[] = [];
  const notes: string[] = [];
  for (const st of statements) {
    const isCard = st.name === 'CCSTMTRS';
    const acct = find(st, isCard ? 'CCACCTFROM' : 'BANKACCTFROM');
    const acctId = val(acct, 'ACCTID') ?? '';
    const acctType = val(acct, 'ACCTTYPE')?.toUpperCase();
    // Required, but some files leave it out: the account it goes to then says it.
    const currency = val(st, 'CURDEF')?.trim().toUpperCase() || null;
    const list = find(st, 'BANKTRANLIST');
    const txs: ExtractedTransaction[] = [];
    const paid: Paid[] = [];
    findAll(list ?? st, 'STMTTRN').forEach((t, i) => {
      if (t.unfinished) {
        notes.push(`Transaction ${i + 1} has an unfinished opening tag; skipped`);
        left.push(`transaction ${i + 1}`);
        return;
      }
      const posted = val(t, 'DTPOSTED') ?? val(t, 'DTUSER');
      const date = parseFlexibleDate(posted, 'YMD');
      const amount = ofxAmount(val(t, 'TRNAMT'));
      if (!date || amount === null) {
        notes.push(`Transaction ${i + 1} has no readable date or amount; skipped`);
        left.push(`transaction ${i + 1}`);
        return;
      }
      const name = val(t, 'NAME') ?? val(find(t, 'PAYEE') ?? t, 'NAME');
      const memo = val(t, 'MEMO');
      // <ORIGCURRENCY>: TRNAMT is already in the account currency, converted at CURRATE from CURSYM.
      // <CURRENCY>: TRNAMT is in CURSYM; multiply by CURRATE for the account currency (OFX 2.1.1 §5.2).
      const origAgg = find(t, 'ORIGCURRENCY');
      const curAgg = origAgg ? undefined : find(t, 'CURRENCY');
      const orig = origAgg ?? curAgg;
      const rate = ofxRate(val(orig ?? t, 'CURRATE'));
      const origCur = val(orig ?? t, 'CURSYM');
      // A rate of 1 with no account currency given is no exchange.
      const converts = Boolean(orig && origCur && (currency ? origCur.toUpperCase() !== currency : rate !== 1) && Number.isFinite(rate) && rate > 0);
      const accountAmount = converts && curAgg ? roundMoney(amount * rate) : amount;
      if (!countable(accountAmount)) {
        notes.push(`Transaction ${i + 1} comes to no amount at its exchange rate; skipped`);
        left.push(`transaction ${i + 1}`);
        return;
      }
      const original = curAgg ? amount : roundMoney(amount / rate);
      // Its own amount stands: only what it was before the exchange cannot be worked out.
      const foreign = converts && countable(original);
      if (converts && !foreign) notes.push(`Transaction ${i + 1}: its amount in ${origCur} could not be worked out from its exchange rate`);
      const originalAmount = foreign ? original : null;
      paid.push({ date, moment: zonedDateTime(posted) });
      txs.push({
        date,
        description: joinDesc(name, memo) || val(t, 'TRNTYPE') || '(no description)',
        amount: accountAmount,
        balanceAfter: null,
        category: null,
        payee: name ?? null,
        pending: false,
        currency,
        originalAmount,
        originalCurrency: foreign ? origCur!.toUpperCase() : null,
        transactionDate: parseFlexibleDate(val(t, 'DTUSER'), 'YMD'),
        time: null,
        sourceId: val(t, 'FITID') ?? null,
        type: val(t, 'TRNTYPE') ?? null,
        reference: val(t, 'REFNUM') ?? val(t, 'CHECKNUM') ?? null,
        counterpartyName: null,
        merchantLocation: null,
        cardLast4: null,
        bankCategory: null,
        fee: null,
        exchangeRate: foreign ? rate : null,
        raw: leaves(t),
        attributes: null,
        merchant: null,
        row: i,
        uncertain: null,
      });
    });
    txs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const ledger = find(st, 'LEDGERBAL');
    const avail = find(st, 'AVAILBAL');
    const balance = ofxAmount(val(ledger, 'BALAMT'));
    const taken = lastDay(val(ledger, 'DTASOF'), paid);
    // Dated either day, a payment would count twice or not at all: no balance is given in place of a wrong one.
    const split = balance === null ? undefined : taken.split;
    if (split) problems.push(`The balance of ${currency ? formatMoney(balance!, { currency }) : balance!.toFixed(2)} is not here, as it was taken at ${split.time.slice(0, 5)} on ${formatDate(split.date)}, between payments of that day, and a balance is of the end of a day: check it against the original, and record one for the end of a day.`);
    accounts.push({
      institutionName: org,
      accountName: null,
      accountType: isCard ? 'credit_card' : acctType === 'SAVINGS' || acctType === 'MONEYMRKT' ? 'savings' : acctType === 'CREDITLINE' ? 'credit_card' : 'current',
      last4: acctId.replace(/\D/g, '').slice(-4) || null,
      currency,
      periodStart: parseFlexibleDate(val(list ?? st, 'DTSTART'), 'YMD'),
      periodEnd: lastDay(val(list ?? st, 'DTEND'), paid).day,
      openingBalance: null,
      closingBalance: split ? null : balance,
      balanceDate: split ? null : taken.day,
      availableBalance: ofxAmount(val(avail, 'BALAMT')),
      creditLimit: null,
      contributionsToDate: null,
      gainLoss: null,
      governmentBonusToDate: null,
      taxYearContributions: null,
      taxYearInterest: null,
      cashBalance: null,
      annualIncome: null,
      interestRate: null,
      statedMoneyIn: null,
      statedMoneyOut: null,
      runningBalanceOf: null,
      transactions: txs,
      holdings: [],
    });
  }
  if (!statements.length) notes.push('No bank or credit-card statement found in this OFX file (investment OFX is not supported yet).');
  return ExtractionSchema.parse({
    documentType: accounts.some((a) => a.accountType === 'credit_card') ? 'credit_card_statement' : 'bank_statement',
    institutionName: org,
    accounts,
    notes,
    confidence: statements.length ? 'high' : 'low',
  });
}
