// The leak guard's private denylist: values from your own data directory that must never appear in
// code, tests, docs or commit messages. Built on demand and cached outside every repository
// (~/.cache/finance/leak-denylist.json, 0600). Nothing here prints a value.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tokenKey } from './text.ts';

/** Bump when the build changes what it collects, so caches are rebuilt. */
const BUILDER_VERSION = 22;

export interface Denylist {
  version: number;
  key: string;
  dataDir: string;
  builtAt: string;
  /** [token key, category] */
  tokens: [string, string][];
  /** Absolute amounts as `pounds.pence`. */
  amounts: string[];
  last4: string[];
  /** Holding units with three or more decimals, trailing zeros removed. */
  units: string[];
}

export interface Extras {
  tokens: { key: string; head: boolean }[];
  patterns: { re: RegExp; head: boolean }[];
}

const ROOT = path.resolve(import.meta.dirname, '../..');
export const configDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'finance');
export const cacheFile = () => path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'finance', 'leak-denylist.json');
export const extrasFile = () => path.join(configDir(), 'leak-extra.txt');

/** Where the data is: --data, then `dataDir` in ~/.config/finance/leak-guard.json, then FINANCE_DATA_DIR. */
export function resolveDataDir(option?: string): string | undefined {
  if (option) return path.resolve(option);
  const config = path.join(configDir(), 'leak-guard.json');
  if (existsSync(config)) {
    const dir = (JSON.parse(readFileSync(config, 'utf8')) as { dataDir?: string }).dataDir;
    if (dir) return path.resolve(dir.replace(/^~(?=\/)/, os.homedir()));
  }
  return process.env.FINANCE_DATA_DIR ? path.resolve(process.env.FINANCE_DATA_DIR) : undefined;
}

// ─── Reading the data ────────────────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter((s): s is string => !!s) : []);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function readJsonl(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const out: unknown[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line that does not parse is skipped; npm run validate reports it.
    }
  }
  return out;
}

function listFiles(dir: string, filter: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, filter));
    else if (entry.isFile() && filter(entry.name)) out.push(full);
  }
  return out;
}

const list = (data: unknown, key: string): Json[] => (isObject(data) && Array.isArray(data[key]) ? data[key].filter(isObject) : []);

/** Every object in a JSON value, depth first. */
function* objects(v: unknown): Generator<Json> {
  if (Array.isArray(v)) for (const x of v) yield* objects(x);
  else if (isObject(v)) {
    yield v;
    for (const x of Object.values(v)) yield* objects(x);
  }
}

// ─── What counts as generic ──────────────────────────────────────────────────────────────────────

/** Words that say what kind of account, product or payment something is, not whose. */
export const GENERIC_WORDS = new Set(
  (
    'a an and the of for to from in on at by with my your our new old main joint sole ' +
    'account accounts current saver savings saving save easy access instant notice fixed rate rates bond bonds term ' +
    'isa isas lisa jisa sipp ssas pension pensions workplace personal stakeholder retirement drawdown annuity ' +
    'card cards credit debit charge loan loans student finance mortgage overdraft cash stocks shares share investment investments ' +
    'investing trading general premium plan plans money purchase reward rewards club plus premier select classic gold platinum ' +
    'black blue green cashback everyday regular monthly weekly annual year years month months day days interest bonus ' +
    'january february march april may june july august september october november december ' +
    'monday tuesday wednesday thursday friday saturday sunday ' +
    'business company limited ltd plc llp inc group holdings uk gb england bank banking building society direct online app ' +
    'payment payments transfer transfers deposit deposits withdrawal withdrawals refund refunds fee fees salary pay wages ' +
    'rent bills bill utilities groceries shopping transport travel holiday holidays gift gifts pot pots space spaces vault ' +
    'balance balances statement wallet tax income allowance dividend dividends maintenance tuition grant award state ' +
    'government national insurance ni hmrc paye employer employee contribution contributions top up ' +
    'visa mastercard amex contactless apple google pay standing order direct debit faster fpi fpo bacs chaps atm ' +
    'giro cheque cheques paid received sent incoming outgoing transaction transactions adjustment reversal counter ' +
    'branch post office cashback ' +
    // interactive investor's own name for itself.
    'ii'
  ).split(/\s+/),
);

/** Words of names this code base already makes public: the institution catalogue and the merchant list. */
export async function publicVocabulary(): Promise<{ words: Set<string>; names: Set<string>; merchantPatterns: RegExp[]; patternWords: Set<string> }> {
  const words = new Set(GENERIC_WORDS);
  /** Words the public patterns are written with ("DODL", "WORKSPACE"): in this repository already. */
  const patternWords = new Set<string>();
  const addPattern = (pattern: string) => {
    for (const w of tokenKey(pattern.replace(/\\[a-z]/gi, ' ')).split(/[^\p{L}\p{N}]+/u)) if (w.length > 1) patternWords.add(w);
  };
  const names = new Set<string>();
  const merchantPatterns: RegExp[] = [];
  const { INSTITUTION_CATALOG } = await import('../../src/shared/institutions.ts');
  const { MERCHANTS } = await import('../../src/shared/merchants.ts');
  for (const i of INSTITUTION_CATALOG) {
    names.add(tokenKey(i.name));
    for (const w of tokenKey(i.name).split(/[^\p{L}\p{N}]+/u)) if (w) words.add(w);
    merchantPatterns.push(new RegExp(i.match, 'i'));
    addPattern(i.match);
  }
  for (const [pattern, payee] of MERCHANTS) {
    names.add(tokenKey(payee));
    for (const w of tokenKey(payee).split(/[^\p{L}\p{N}]+/u)) if (w) words.add(w);
    merchantPatterns.push(new RegExp(pattern, 'i'));
    addPattern(pattern);
  }
  return { words, names, merchantPatterns, patternWords };
}

/** A name made only of generic and public words (and small numbers or years): "Chase Saver". */
function genericName(key: string, words: Set<string>, dictionary?: Set<string>): boolean {
  const parts = key.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // An initial ("J Smith") makes it a person's name, whatever words follow.
  if (dictionary && parts.some((w) => /^\p{L}$/u.test(w) && w !== 'a' && w !== 'i')) dictionary = undefined;
  return parts.every((w) => words.has(w) || dictionary?.has(w) || /^\d{1,2}$/.test(w) || /^(19|20)\d{2}$/.test(w));
}

const DICTIONARY_FILES = ['/usr/share/dict/british-english', '/usr/share/dict/words'];

/**
 * The system word list's common words (lower-case entries only: capitalised ones are names). Payees,
 * descriptions and places made only of these ("Cheque paid in") are bank wording, not anyone's. No
 * list, no filter: more matches, never fewer.
 */
export function commonWords(): Set<string> | undefined {
  const words = new Set<string>();
  for (const file of DICTIONARY_FILES) {
    try {
      for (const w of readFileSync(file, 'utf8').split('\n')) if (w && w === w.toLowerCase()) words.add(w.replace(/'s$/, ''));
    } catch {
      // Not installed.
    }
  }
  return words.size ? words : undefined;
}

/**
 * Every word the system word list has, names too ("Jones", "London"): what is not in it is distinctive.
 * With no list nothing can be told apart, so no word is taken by itself (`hasWordList`).
 */
function knownWords(): Set<string> | undefined {
  const words = new Set<string>();
  for (const file of DICTIONARY_FILES) {
    try {
      for (const w of readFileSync(file, 'utf8').split('\n')) if (w) words.add(w.toLowerCase().replace(/'s$/, ''));
    } catch {
      // Not installed.
    }
  }
  return words.size ? words : undefined;
}

export const hasWordList = (): boolean => DICTIONARY_FILES.some((f) => existsSync(f));

/** The given names src/shared/people.ts knows (read as text: that module needs the bundler's imports). */
export function givenNames(): Set<string> {
  try {
    const text = readFileSync(path.join(ROOT, 'src/shared/people.ts'), 'utf8');
    const start = text.indexOf('const FIRST_NAMES');
    const block = text.slice(start, text.indexOf(').split(', start));
    return new Set([...block.matchAll(/'([^']*)'/g)].flatMap((m) => m[1]!.split(/\s+/)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** The names of the categories everyone starts with (src/shared/categories.ts, read as text for the same reason). */
function usualCategories(): Set<string> {
  try {
    return new Set([...readFileSync(path.join(ROOT, 'src/shared/categories.ts'), 'utf8').matchAll(/\['[a-z0-9-]+', '([^']+)'/g)].map((m) => tokenKey(m[1]!)));
  } catch {
    return new Set();
  }
}

// ─── Amounts ─────────────────────────────────────────────────────────────────────────────────────

/** Fields that hold money (MoneySchema in src/shared/schema.ts) and a payslip's year-to-date keys. */
const MONEY_KEYS = new Set(
  (
    'amount amountMax amountMin annual annualAmount annualIncome availableBalance balance balanceAfter bonusToDate cash ' +
    'cashBalance closingBalance contributions contributionsToDate costBasis creditLimit deductions difference ' +
    'estimatedPay fee gain gainLoss governmentBonusToDate grossSalary leavingPay limit minimumPayment moneyIn moneyOut ' +
    'monthly net netAssets ni nonTaxable openingBalance originalAmount outstanding payments pension propertyPrice rate ' +
    'readBalance residual statedMoneyIn statedMoneyOut targetAmount tax taxable taxablePay taxYearContributions taxYearInterest total totalValue ' +
    'value voluntaryCost weekly gross niEmployer niablePay pensionEmployer studentLoan ssp smp taxCredit ' +
    // A company's books for Corporation Tax: an asset's market value and what it fetched, and the tax figures brought forward.
    'marketValue proceeds mainPool specialPool tradingLosses nonTradingDeficits preTradingExpenditure tradingLossesBefore2017 nonTradingDeficitsBefore2017 ' +
    // A company's accounts notes: an advance to a director written off or waived.
    'writtenOff waived ' +
    // Money set aside (earmarks.json): what a pot opened with, what was checked, and a rule's most.
    'opening setAside spendable upTo ' +
    // Capital gains records (cgt.json).
    'allowableCostGbp amountGbp proceedsGbp feesGbp valueAfterGbp newValueGbp keptValueGbp cashGbp'
  ).split(/\s+/),
);

/**
 * £100 or more with pence, or £1,000 or more in whole pounds that is neither round (a multiple of £50)
 * nor a year. Placeholders are not distinctive however large: one digit repeated (9999) or all nines
 * (999.99).
 */
export function distinctiveAmount(n: number): string | undefined {
  const pence = Math.round(Math.abs(n) * 100);
  if (!Number.isFinite(pence)) return undefined;
  const pounds = Math.floor(pence / 100);
  const rest = pence % 100;
  if (/^(\d)\1+$/.test(String(rest ? pence : pounds))) return undefined;
  if (rest) return pounds >= 100 ? `${pounds}.${String(rest).padStart(2, '0')}` : undefined;
  if (pounds < 1000 || pounds % 50 === 0 || (pounds >= 1900 && pounds <= 2100)) return undefined;
  return `${pounds}.00`;
}

/**
 * Amounts the UK rules make public (src/shared/uk.ts, docs/UK_RULES.md): a personal allowance or a
 * full State Pension in your data is everyone's figure, not yours.
 */
function publicAmounts(): Set<string> {
  const out = new Set<string>();
  for (const f of ['src/shared/uk.ts', 'docs/UK_RULES.md']) {
    let text = '';
    try {
      text = readFileSync(path.join(ROOT, f), 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(/\d[\d,_]*(?:\.\d{1,2})?/g)) {
      const a = distinctiveAmount(Number(m[0].replace(/[,_]/g, '')));
      if (a) out.add(a);
    }
  }
  return out;
}

/**
 * A small company's figure: its filings' VAT boxes, micro-entity lines and Corporation Tax are small
 * enough that £250 in whole pounds can be telling. £100 or more with pence (as `distinctiveAmount`), or
 * £250 or more in whole pounds that is not a multiple of £10 nor a year, nor a placeholder.
 */
export function distinctiveCompanyAmount(n: number): string | undefined {
  const pence = Math.round(Math.abs(n) * 100);
  if (!Number.isFinite(pence) || pence % 100) return distinctiveAmount(n);
  const pounds = pence / 100;
  if (/^(\d)\1+$/.test(String(pounds))) return undefined;
  if (pounds < 250 || pounds % 10 === 0 || (pounds >= 1900 && pounds <= 2100)) return undefined;
  return `${pounds}.00`;
}

/**
 * Filings (a company's books): their references, and every figure they hold, at the small-company
 * threshold; a VAT return's corrections of earlier errors (`corrections`) and its own errors reported
 * separately (`disclosed`, with HMRC's reference) too; and the director who signed accounts filed
 * (`approvedBy`), a person's name.
 */
function collectFilings(filings: Json[], addReference: (value: string | undefined) => void, into: Set<string>, addName: (value: string | undefined) => void = () => {}, addPlace: (value: string | undefined) => void = () => {}): void {
  const add = (v: unknown) => {
    const a = typeof v === 'number' ? distinctiveCompanyAmount(v) : undefined;
    if (a) into.add(a);
  };
  for (const f of filings) {
    addReference(str(f.reference));
    addName(str(f.approvedBy));
    addPlace(str(f.registeredOffice));
    for (const o of objects(f.figures)) for (const v of Object.values(o)) add(v);
    for (const c of Array.isArray(f.corrections) ? f.corrections.filter(isObject) : []) add(c.amount);
    if (isObject(f.disclosed)) {
      add(f.disclosed.amount);
      addReference(str(f.disclosed.reference));
    }
  }
}

/** Each company's books' filings (`books.filings`), in companies.json or a proposal's `before.companies`. */
const booksFilings = (companies: Json[]): Json[] => companies.flatMap((c) => (isObject(c.books) && Array.isArray(c.books.filings) ? c.books.filings.filter(isObject) : []));

/**
 * The filings in decided proposals (proposals/*.json): those an `add_filing` change records, any a
 * `set_company_books` change carries, and those of the companies as they were before (`before.companies`).
 */
function proposalFilings(proposals: unknown[]): Json[] {
  const out: Json[] = [];
  for (const p of proposals.filter(isObject)) {
    for (const c of Array.isArray(p.changes) ? p.changes.filter(isObject) : []) {
      if (c.kind === 'add_filing' && isObject(c.filing)) out.push(c.filing);
      if (c.kind === 'set_company_books' && isObject(c.books) && Array.isArray(c.books.filings)) out.push(...c.books.filings.filter(isObject));
    }
    if (isObject(p.before) && Array.isArray(p.before.companies)) out.push(...booksFilings(p.before.companies.filter(isObject)));
  }
  return out;
}

/**
 * A company's general ledger (journals.jsonl, its own accounts' rows): every money figure in it at a
 * small company's threshold (`distinctiveCompanyAmount`), as a VAT box is: a company's £262 hosting bill
 * or a journal's £612 dividend is as telling as its filings' figures. Nested values too (a row's coding
 * and its lines, a journal's lines).
 */
function collectCompanyAmounts(value: unknown, into: Set<string>): void {
  for (const obj of objects(value)) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'number' || !MONEY_KEYS.has(k)) continue;
      const a = distinctiveCompanyAmount(v);
      if (a) into.add(a);
    }
  }
}

/** The journals in decided proposals: those an `add_journal` change writes, and those a removal kept (`before.journals`). */
function proposalJournals(proposals: unknown[]): Json[] {
  const out: Json[] = [];
  for (const p of proposals.filter(isObject)) {
    for (const c of Array.isArray(p.changes) ? p.changes.filter(isObject) : []) if (c.kind === 'add_journal' && isObject(c.journal)) out.push(c.journal);
    if (isObject(p.before) && Array.isArray(p.before.journals)) out.push(...p.before.journals.filter(isObject));
  }
  return out;
}

function collectAmounts(value: unknown, into: Set<string>, units: Set<string>): void {
  for (const obj of objects(value)) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && MONEY_KEYS.has(k)) {
        const a = distinctiveAmount(v);
        if (a) into.add(a);
      } else if (k === 'yearToDate' && isObject(v)) {
        for (const x of Object.values(v)) if (typeof x === 'number') {
          const a = distinctiveAmount(x);
          if (a) into.add(a);
        }
      } else if (k === 'units' && typeof v === 'number') {
        const s = String(Math.abs(v));
        if (/\.\d{3,}$/.test(s)) units.add(s.replace(/0+$/, ''));
      }
    }
  }
}

// ─── Building ────────────────────────────────────────────────────────────────────────────────────

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

function dateVariants(iso: string): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return [];
  const [, y, mm, dd] = m as unknown as [string, string, string, string];
  const d = String(Number(dd));
  const mo = String(Number(mm));
  const month = MONTHS[Number(mm) - 1]!;
  return [
    iso,
    `${dd}/${mm}/${y}`,
    `${d}/${mo}/${y}`,
    `${dd}-${mm}-${y}`,
    `${dd}.${mm}.${y}`,
    `${y}/${mm}/${dd}`,
    `${y}${mm}${dd}`,
    `${d} ${month} ${y}`,
    `${dd} ${month} ${y}`,
    `${d} ${month.slice(0, 3)} ${y}`,
    `${dd} ${month.slice(0, 3)} ${y}`,
    `${month} ${d}, ${y}`,
    `${month} ${d} ${y}`,
  ];
}

function payeVariants(ref: string): string[] {
  const m = /^\s*(\d{3})\s*\/\s*([A-Za-z0-9]+)\s*$/.exec(ref);
  if (!m) return [ref];
  const [, office, rest] = m as unknown as [string, string, string];
  return [`${office}/${rest}`, `${office} / ${rest}`, `${office} /${rest}`, `${office}/ ${rest}`, `${office}${rest}`, `${office} ${rest}`, ...(rest.length >= 6 ? [rest] : [])];
}

const IDENTIFIER_KEYS = /^(reference|customerNumber|policyNumber|membershipNumber|memberNumber|accountNumber|rollNumber|certificate|holderNumber|bondHolderNumber|utr|uniqueTaxpayerReference|employeeNumber|worksNumber|payrollNumber|payerReference|payeReference|contractNumber|agreementNumber|bookingReference)$/;
const AGREEMENT_DETAIL_LABELS = /address|flat|room|block|street|property|landlord|tenant|guarantor|reference|number|name|postcode|contact|phone|email|resident/i;

/**
 * How many times a payee may appear and still count as rare. Every payee that is not a public name
 * is denylisted; a rare one's descriptions and references are too.
 */
export const RARE_PAYEE = 3;

export interface BuildStats {
  [category: string]: number;
}

export async function buildDenylist(dataDir: string): Promise<{ denylist: Denylist; stats: BuildStats }> {
  const { words, names: publicNameSet, merchantPatterns, patternWords } = await publicVocabulary();
  const file = (name: string) => path.join(dataDir, name);
  const given = givenNames();
  const dictionary = commonWords();
  const tokens = new Map<string, string>();
  const stats: BuildStats = {};
  /** `generic`: false keeps it whatever it is; `words` also drops it when it is only common words. */
  const add = (category: string, value: string | undefined, opts: { min?: number; generic?: false | 'names' | 'words' } = {}) => {
    if (!value) return;
    const key = tokenKey(value);
    if (key.length < (opts.min ?? 4) || tokens.has(key)) return;
    const generic = opts.generic ?? 'names';
    if (generic && (genericName(key, words, generic === 'words' ? dictionary : undefined) || publicNameSet.has(key))) return;
    // A given name on its own ("Gordon") is a payee no one can be found by.
    if (generic === 'words' && given.has(key)) return;
    tokens.set(key, category);
    stats[category] = (stats[category] ?? 0) + 1;
  };
  // An employer's or company's own word ("Quillfeather" of "Quillfeather Analytics Ltd") names it on its own too,
  // unless it is a given name, a common word, a public name or a town (a city is allowed to show).
  const txs: Json[] = [];
  for (const f of listFiles(file('transactions'), (n) => n.endsWith('.jsonl'))) txs.push(...readJsonl(f).filter(isObject));
  const towns = new Set(txs.flatMap((t) => (isObject(t.merchant) && str(t.merchant.city) ? tokenKey(str(t.merchant.city)!).split(/[^\p{L}\p{N}]+/u) : [])));
  const addWords = (category: string, value: string | undefined) => {
    for (const w of tokenKey(value ?? '').split(/[^\p{L}\p{N}]+/u)) {
      if (w.length >= 4 && !/\d/.test(w) && !words.has(w) && !given.has(w) && !dictionary?.has(w) && !towns.has(w)) add(category, w, { generic: false });
    }
  };
  const addIdentifier = (value: string | undefined) => {
    if (value && /\d/.test(value) && value.replace(/\W/g, '').length >= 5) add('identifier', value, { min: 5, generic: false });
  };

  // You.
  const profile = readJson(file('profile.json'));
  if (isObject(profile)) {
    const name = str(profile.name);
    if (name) {
      add('owner-name', name, { generic: false });
      const parts = name.split(/\s+/);
      if (parts.length > 1) add('owner-name', parts[parts.length - 1], { generic: false });
    }
    const dob = str(profile.dateOfBirth);
    if (dob) for (const v of dateVariants(dob)) add('date-of-birth', v, { min: 6, generic: false });
    for (const e of Array.isArray(profile.employers) ? profile.employers.filter(isObject) : []) add('employer', str(e.name));
  }

  // People, accounts, jobs, companies, agreements.
  const known = knownWords();
  /** A word that could only be someone's or somewhere's: in no dictionary, name list or public list. */
  const distinctive = (w: string) => !!known && w.length >= 4 && !/\d/.test(w) && !words.has(w) && !given.has(w) && !known.has(w) && !patternWords.has(w) && !towns.has(w);
  for (const p of list(readJson(file('people.json')), 'people')) {
    for (const n of [str(p.name), ...strings(p.names)]) {
      add('person', n, { generic: false });
      // A surname no dictionary has finds them on its own; "Jones" or "Baker" would find everyone.
      const parts = tokenKey(n ?? '').split(/[^\p{L}\p{N}']+/u).filter(Boolean);
      if (parts.length > 1 && distinctive(parts.at(-1)!)) add('person', parts.at(-1), { generic: false });
    }
  }
  const last4 = new Set<string>();
  for (const a of list(readJson(file('accounts.json')), 'accounts')) {
    add('account', str(a.name));
    for (const n of strings(a.aliases)) add('account', n);
    const l4 = str(a.last4);
    if (l4) last4.add(l4);
    if (isObject(a.pension)) add('employer', str(a.pension.employer));
    for (const o of objects(a.attributes)) for (const [k, v] of Object.entries(o)) if (IDENTIFIER_KEYS.test(k)) addIdentifier(str(v));
  }
  for (const e of list(readJson(file('employments.json')), 'employments')) {
    add('employer', str(e.employer));
    addWords('employer', str(e.employer));
    for (const n of strings(e.aliases)) {
      add('employer', n);
      addWords('employer', n);
    }
    const paye = str(e.payeReference);
    if (paye) for (const v of payeVariants(paye)) add('paye-reference', v, { min: 5, generic: false });
    for (const n of strings(e.payrollNumbers)) if (n.length >= 5 || (n.length >= 4 && /[a-z]/i.test(n))) add('payroll-number', n, { min: 4, generic: false });
  }
  const companies = list(readJson(file('companies.json')), 'companies');
  for (const c of companies) {
    add('company', str(c.name));
    addWords('company', str(c.name));
    add('company-number', str(c.number), { generic: false });
    for (const h of Array.isArray(c.holdings) ? c.holdings.filter(isObject) : []) addIdentifier(str(h.certificate));
  }
  for (const a of list(readJson(file('agreements.json')), 'agreements')) {
    add('agreement', str(a.name));
    add('agreement', str(a.counterparty));
    add('agreement', str(a.paidBy));
    for (const n of strings(a.names)) add('agreement', n);
    addIdentifier(str(a.reference));
    for (const d of Array.isArray(a.details) ? a.details.filter(isObject) : []) {
      if (AGREEMENT_DETAIL_LABELS.test(str(d.label) ?? '')) add('agreement', str(d.value));
    }
  }

  // Payslips, figures and HMRC's records: employers, references and payroll numbers.
  for (const p of readJsonl(file('payslips.jsonl')).filter(isObject)) {
    add('employer', str(p.employer));
    for (const n of strings(p.otherNames)) add('employer', n);
    const n = str(p.payrollNumber);
    if (n && (n.length >= 5 || (n.length >= 4 && /[a-z]/i.test(n)))) add('payroll-number', n, { min: 4, generic: false });
  }
  for (const f of readJsonl(file('figures.jsonl')).filter(isObject)) {
    if (f.employmentId || /pay|pension|national_insurance|tax_deducted|student_loan/.test(String(f.kind))) add('employer', str(f.payer));
    add('employer', str(f.paidBy));
    const ref = str(f.payerReference);
    if (ref && /^\d{3}\s*\//.test(ref)) for (const v of payeVariants(ref)) add('paye-reference', v, { min: 5, generic: false });
    else addIdentifier(ref);
  }
  for (const o of objects(readJsonl(file('hmrc.jsonl')))) {
    for (const [k, v] of Object.entries(o)) {
      if (/^employer(Name)?$/.test(k)) add('employer', str(v));
      else if (/payeReference|employerReference/.test(k)) for (const x of payeVariants(str(v) ?? '')) add('paye-reference', x, { min: 5, generic: false });
    }
  }

  // Transactions: payees no one would call a chain, and what their rows said.
  const isPublic = (s: string) => publicNameSet.has(tokenKey(s)) || merchantPatterns.some((re) => re.test(s));
  const counts = new Map<string, number>();
  const payeeOf = (t: Json) => tokenKey(str(t.payee) ?? str(t.counterpartyName) ?? str(t.description) ?? '');
  for (const t of txs) counts.set(payeeOf(t), (counts.get(payeeOf(t)) ?? 0) + 1);
  for (const t of txs) {
    const l4 = str(t.cardLast4);
    if (l4) last4.add(l4);
    const payee = str(t.payee);
    const description = str(t.description);
    const named = payee ?? str(t.counterpartyName) ?? description;
    if (!named || isPublic(named)) continue;
    add('payee', payee, { generic: 'words' });
    add('payee', str(t.counterpartyName), { generic: 'words' });
    if (isObject(t.merchant)) {
      add('payee', str(t.merchant.name), { generic: 'words' });
      add('place', str(t.merchant.address), { min: 6, generic: 'words' });
      add('place', str(t.merchant.postcode), { min: 5, generic: false });
    }
    add('place', str(t.place), { min: 6, generic: 'words' });
    // A one-off payment's own words are as telling as its payee: they are what a test copies.
    if ((counts.get(payeeOf(t)) ?? 0) <= RARE_PAYEE) {
      if (description && description.length >= 10) add('description', description, { generic: 'words' });
      const ref = str(t.reference);
      if (ref && ref.length >= 6) add('identifier', ref, { min: 6, generic: 'words' });
    }
  }

  // Amounts, units and the rest of the identifiers, from every record that holds them.
  const amounts = new Set<string>();
  const units = new Set<string>();
  collectAmounts(txs, amounts, units);
  for (const name of ['payslips.jsonl', 'figures.jsonl', 'hmrc.jsonl', 'terms.jsonl']) collectAmounts(readJsonl(file(name)), amounts, units);
  for (const name of ['profile.json', 'agreements.json', 'companies.json', 'employments.json', 'goals.json', 'budgets.json', 'coverage.json', 'accounts.json']) {
    collectAmounts(readJson(file(name)), amounts, units);
  }
  for (const dir of ['balances', 'holdings']) for (const f of listFiles(file(dir), (n) => n.endsWith('.jsonl'))) collectAmounts(readJsonl(f), amounts, units);
  for (const dir of ['imports', 'proposals']) for (const f of listFiles(file(dir), (n) => n.endsWith('.json'))) collectAmounts(readJson(f), amounts, units);
  // A company's filings: references (a submission receipt, a payment reference) and small figures.
  // Four digits at least: a form's name ("CT600", "CS01") is everyone's.
  const addReference = (ref: string | undefined) => {
    if (ref && (ref.match(/\d/g) ?? []).length >= 4 && ref.replace(/\W/g, '').length >= 5) add('filing-reference', ref, { min: 5, generic: false });
  };
  // The director who signed accounts filed: a person, by name and surname.
  const addSigner = (name: string | undefined) => {
    add('person', name, { generic: false });
    const parts = (name ?? '').split(/\s+/);
    if (parts.length > 1) add('person', parts.at(-1), { generic: false });
  };
  // The registered office on accounts filed: the whole address, and its distinctive words (a street, a postcode).
  const addOffice = (office: string | undefined) => {
    add('place', office, { min: 6, generic: false });
    for (const part of (office ?? '').split(/,\s*/)) add('place', part.trim(), { min: 6, generic: 'words' });
    addWords('place', office);
  };
  collectFilings(booksFilings(companies), addReference, amounts, addSigner, addOffice);
  // What the owner wrote in a period's accounts notes (a lease, a guarantee, a loan's conditions): the
  // words, as a journal's memo is read. Their totals are read with the books' figures below.
  for (const c of companies) {
    const notes = isObject(c.books) && Array.isArray(c.books.accountsNotes) ? c.books.accountsNotes.filter(isObject) : [];
    for (const nt of notes) {
      // The approval given before filing: who signs, and the registered office.
      addSigner(str(nt.signingDirector));
      addOffice(str(nt.registeredOffice));
      add('filing-note', str(nt.principalActivities), { min: 10, generic: 'words' });
      for (const k of ['offBalanceSheet', 'commitments', 'directors'] as const) {
        const text = isObject(nt[k]) ? str(nt[k].text) : undefined;
        add('filing-note', text, { min: 10, generic: 'words' });
        addWords('filing-note', text);
      }
      if (isObject(nt.advances))
        for (const k of ['interest', 'conditions'] as const) {
          add('filing-note', str(nt.advances[k]), { min: 10, generic: 'words' });
          addWords('filing-note', str(nt.advances[k]));
        }
    }
  }
  // Its dividends: the shareholders and the director by name, where the board met, a note, and the totals
  // (each holder's amount is read with the books' figures below).
  for (const c of companies) {
    for (const d of isObject(c.books) && Array.isArray(c.books.dividends) ? c.books.dividends.filter(isObject) : []) {
      addSigner(str(d.directorName));
      for (const h of Array.isArray(d.shareholders) ? d.shareholders.filter(isObject) : []) addSigner(str(h.name));
      addOffice(str(d.meetingLocation));
      add('filing-note', str(d.note), { min: 10, generic: 'words' });
      addWords('filing-note', str(d.note));
      const total = typeof d.totalAmount === 'number' ? distinctiveCompanyAmount(d.totalAmount) : undefined;
      if (total) amounts.add(total);
    }
  }
  // A company's books' own figures for Corporation Tax (tax brought forward, the AIA allocated to it), at the small-company threshold.
  collectCompanyAmounts(
    companies.flatMap((c) => (isObject(c.books) ? [{ ...c.books, filings: [] }] : [])),
    amounts,
  );
  const decided = listFiles(file('proposals'), (n) => n.endsWith('.json')).map(readJson);
  collectFilings(proposalFilings(decided), addReference, amounts, addSigner, addOffice);
  // A company's general ledger: its own accounts' rows and its journals, at the small-company threshold,
  // and each journal's own words (its memo and evidence, which name who and what it was).
  const companyAccounts = new Set(list(readJson(file('accounts.json')), 'accounts').flatMap((a) => (str(a.companyId) ? [str(a.id)!] : [])));
  collectCompanyAmounts(
    txs.filter((t) => companyAccounts.has(str(t.accountId) ?? '')),
    amounts,
  );
  const journals = [...readJsonl(file('journals.jsonl')).filter(isObject), ...proposalJournals(decided)];
  collectCompanyAmounts(journals, amounts);
  for (const j of journals) {
    add('journal', str(j.memo), { min: 10, generic: 'words' });
    addWords('journal', str(j.memo));
    add('journal', str(j.evidence), { min: 10, generic: 'words' });
    addIdentifier(str(j.evidence));
    // Why an earlier period was put right.
    if (isObject(j.priorPeriodAdjustment)) {
      add('journal', str(j.priorPeriodAdjustment.reason), { min: 10, generic: 'words' });
      addWords('journal', str(j.priorPeriodAdjustment.reason));
    }
  }
  // What you wrote yourself: money set aside, your rules, notes, plans and return, and what receipts say.
  const publicWords = new Set([...words, ...patternWords]);
  /** Words of yours: whole when they are a phrase of their own, the names in them, and the amounts. */
  const addWritten = (category: string, value: unknown) => {
    const text = str(value);
    if (!text) return;
    if (text.length <= 200 && (known || /\s/.test(text)) && !isPublic(text) && !genericName(tokenKey(text), publicWords, dictionary)) add(category, text, { min: 6, generic: 'words' });
    // Only words written as names are: a dictionary does not have every ordinary word either.
    for (const m of text.normalize('NFKC').matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}']+/gu)) {
      const w = tokenKey(m[0]).replace(/'s?$/, '');
      if (distinctive(w)) add(category, w, { generic: false });
    }
    for (const m of text.matchAll(/£\s?(\d[\d,]*(?:\.\d{1,2})?)/g)) {
      const a = distinctiveAmount(Number(m[1]!.replace(/,/g, '')));
      if (a) amounts.add(a);
    }
  };
  /** What a rule matches: its words, unless they are a chain's or a pattern. */
  const addMatch = (category: string, match: unknown) => {
    if (isObject(match) && match.op !== 'regex') addWritten(category, match.value);
  };

  const earmarks = readJson(file('earmarks.json'));
  collectAmounts(earmarks, amounts, units);
  for (const p of list(earmarks, 'pots')) {
    addWritten('earmark', p.name);
    addWritten('earmark', p.purpose);
    if (isObject(p.carried)) collectAmounts(Object.values(p.carried).map((amount) => ({ amount })), amounts, units);
    for (const r of list(p, 'rules')) {
      for (const v of [r.name, r.note]) addWritten('earmark', v);
      addMatch('earmark', r.text);
    }
  }
  if (isObject(earmarks) && isObject(earmarks.decisions)) for (const d of Object.values(earmarks.decisions).filter(isObject)) addWritten('earmark', d.reason);

  const rules = readJson(file('rules.json'));
  collectAmounts(rules, amounts, units);
  for (const r of list(rules, 'rules')) {
    addWritten('rule', r.name);
    addMatch('rule', r.match);
    if (isObject(r.set)) addWritten('rule', r.set.payee);
  }

  const notes = readJsonl(file('notes.jsonl')).filter(isObject);
  const plans = readJsonl(file('context.jsonl')).filter(isObject);
  collectAmounts(notes, amounts, units);
  collectAmounts(plans, amounts, units);
  for (const n of notes) {
    addWritten('note', n.text);
    // What an agent proposed to record from it: the same shape as a plan or fact you confirmed.
    for (const p of list(n, 'proposals')) if (isObject(p.record)) addWritten('note', p.record.statement);
  }
  for (const c of plans) {
    addWritten('context', c.statement);
    for (const o of objects(c.detail)) for (const [k, v] of Object.entries(o)) if (IDENTIFIER_KEYS.test(k)) addIdentifier(str(v));
  }

  for (const r of readJsonl(file('receipts.jsonl')).filter(isObject)) {
    collectAmounts(r, amounts, units);
    if (!isObject(r.reading)) continue;
    addWritten('receipt', r.reading.merchant);
    for (const l of list(r.reading, 'lines')) if ((str(l.description) ?? '').length >= 10) add('receipt', str(l.description), { min: 10, generic: 'words' });
    for (const n of strings(r.reading.notes)) addWritten('receipt', n);
  }

  // Goals, categories of your own, what a review asked of you, and what you said of an account's records.
  for (const g of list(readJson(file('goals.json')), 'goals')) {
    addWritten('goal', g.name);
    addWritten('goal', g.notes);
  }
  const usual = usualCategories();
  for (const c of list(readJson(file('categories.json')), 'categories')) if (!usual.has(tokenKey(str(c.name) ?? ''))) addWritten('category', c.name);
  const actions = readJson(file('actions.json'));
  collectAmounts(actions, amounts, units);
  for (const a of list(actions, 'actions')) {
    for (const v of [a.what, a.why, isObject(a.closed) ? a.closed.reason : undefined, isObject(a.decision) ? a.decision.note : undefined]) addWritten('action', v);
    for (const e of list(a, 'evidence')) addWritten('action', e.label);
  }
  for (const c of list(readJson(file('coverage.json')), 'confirmations')) addWritten('coverage', c.note);
  // Assumptions: what yours rest on, and why. An agent's come from public research, which is all it is
  // given (docs/AGENTS.md), so its words are published ones ("FTSE", a fund house); its figures count.
  const assumptions = readJsonl(file('assumptions.jsonl')).filter(isObject);
  collectAmounts(assumptions, amounts, units);
  for (const a of assumptions) {
    const yours = !isObject(a.provenance) || a.provenance.setBy === 'owner';
    for (const v of [a.source, a.rationale]) if (yours) addWritten('assumption', v);
  }

  // Your return's answers and figures: a figure is a money value here whatever its box.
  for (const r of list(readJson(file('returns.json')), 'returns')) {
    for (const e of Object.values(isObject(r.entries) ? r.entries : {}).filter(isObject)) {
      collectAmounts(e, amounts, units);
      addWritten('return', e.value);
      addWritten('return', e.note);
      addIdentifier(/^[\w /-]{5,30}$/.test(str(e.value) ?? '') && !/^\d{4}-\d{2}-\d{2}$/.test(str(e.value)!) ? str(e.value) : undefined);
    }
  }

  // What you gave for capital gains: a holding's units and cost, a sale, a loss, and your notes.
  const cgt = readJson(file('cgt.json'));
  collectAmounts(cgt, amounts, units);
  for (const a of list(cgt, 'adjustments')) addWritten('capital gains', a.note);

  for (const a of publicAmounts()) amounts.delete(a);
  stats.amount = amounts.size;
  stats.last4 = last4.size;
  stats.units = units.size;

  const denylist: Denylist = {
    version: BUILDER_VERSION,
    key: denylistKey(dataDir),
    dataDir,
    builtAt: new Date().toISOString(),
    tokens: [...tokens],
    amounts: [...amounts],
    last4: [...last4],
    units: [...units],
  };
  return { denylist, stats };
}

// ─── Cache ───────────────────────────────────────────────────────────────────────────────────────

/** Changes whenever a file in the data directory (other than the stored documents) or the public lists change. */
export function denylistKey(dataDir: string): string {
  const hash = createHash('sha256').update(`v${BUILDER_VERSION}\0${dataDir}\0`);
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (full !== path.join(dataDir, 'documents') && e.name !== '.git') walk(full);
      } else if (e.isFile()) {
        const s = statSync(full);
        hash.update(`${path.relative(dataDir, full)}\0${s.size}\0${s.mtimeMs}\n`);
      }
    }
  };
  walk(dataDir);
  // The public lists by content (every worktree has its own copies), the dictionaries by date.
  for (const f of ['src/shared/merchants.ts', 'src/shared/institutions.ts', 'src/shared/uk.ts', 'src/shared/people.ts', 'src/shared/categories.ts', 'docs/UK_RULES.md']) {
    try {
      hash.update(`${f}\0`).update(readFileSync(path.join(ROOT, f))).update('\n');
    } catch {
      // Missing: the vocabulary is smaller, and the key says so.
    }
  }
  for (const f of DICTIONARY_FILES) {
    try {
      const s = statSync(f);
      hash.update(`${f}\0${s.size}\0${s.mtimeMs}\n`);
    } catch {
      // Not installed.
    }
  }
  return hash.digest('hex');
}

function insideRepository(dir: string): boolean {
  let probe = dir;
  while (!existsSync(probe)) probe = path.dirname(probe);
  // A git hook runs with GIT_DIR and friends set, which would make every directory look inside it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  try {
    return execFileSync('git', ['-C', probe, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  } catch {
    return false;
  }
}

export function writeCache(denylist: Denylist, file = cacheFile()): void {
  const dir = path.dirname(file);
  if (insideRepository(dir)) throw new Error(`refusing to write the denylist inside a git repository (${dir})`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(denylist), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readCache(dataDir: string, file = cacheFile()): Denylist | undefined {
  if (!existsSync(file)) return undefined;
  const cached = readJson(file) as Denylist | undefined;
  if (!cached || cached.version !== BUILDER_VERSION || cached.dataDir !== dataDir || cached.key !== denylistKey(dataDir)) return undefined;
  return cached;
}

/** The cached denylist for this data directory, rebuilt when the data has changed. */
export async function loadDenylist(dataDir: string, opts: { rebuild?: boolean; cache?: boolean } = {}): Promise<{ denylist: Denylist; built: boolean; stats?: BuildStats }> {
  const cache = opts.cache !== false;
  if (cache && !opts.rebuild) {
    const cached = readCache(dataDir);
    if (cached) return { denylist: cached, built: false };
  }
  const { denylist, stats } = await buildDenylist(dataDir);
  if (cache) writeCache(denylist);
  return { denylist, built: true, stats };
}

// ─── Extras ──────────────────────────────────────────────────────────────────────────────────────

/**
 * ~/.config/finance/leak-extra.txt: one token per line, `#` for comments, `re:` before a regular
 * expression (matched against lower-cased text). `head:` before either flags it everywhere except a
 * --history scan: for names that are fine in old commits but must not come back.
 */
export function parseExtras(text: string): Extras {
  const extras: Extras = { tokens: [], patterns: [] };
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const head = line.startsWith('head:');
    if (head) line = line.slice(5).trim();
    if (line.startsWith('re:')) extras.patterns.push({ re: new RegExp(line.slice(3), 'gu'), head });
    else extras.tokens.push({ key: tokenKey(line), head });
  }
  return extras;
}

export function loadExtras(file = extrasFile()): Extras {
  return existsSync(file) ? parseExtras(readFileSync(file, 'utf8')) : { tokens: [], patterns: [] };
}
