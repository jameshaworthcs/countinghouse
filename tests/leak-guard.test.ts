// The leak guard (scripts/leak-guard.ts): its denylist, matching, masking, patterns and modes. The
// persona here is invented, and inputs shaped like personal data (NI numbers, card numbers, IBANs)
// are put together at run time so this file holds none.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDenylist, distinctiveAmount, distinctiveCompanyAmount, hasWordList, parseExtras, type Denylist } from '../scripts/leak-guard/denylist.ts';
import { trackedOn } from '../scripts/leak-guard/git.ts';
import { ibanValid, luhn, scanPatterns } from '../scripts/leak-guard/patterns.ts';
import { Allowlist, Scanner } from '../scripts/leak-guard/scan.ts';
import { globToRegExp, mask, splitCamel, tokenKey, trieSource, bounded, wordKey } from '../scripts/leak-guard/text.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const GUARD = path.join(ROOT, 'scripts/leak-guard.ts');
const INSTALL = path.join(ROOT, 'scripts/hooks-install.ts');
const stamp = '2026-01-01T00:00:00+00:00';

// ─── The persona ─────────────────────────────────────────────────────────────────────────────────

const OWNER = 'Orla Penhallow';
const FRIEND = 'Tamsin Kerridge';
const EMPLOYER = 'Quillfeather Analytics Ltd';
const PAYE = ['475', 'QF90210'].join('/');
const PAYROLL = 'QF88123';
const COMPANY_NO = '0' + '9876543';
const PAYEE = 'Moorgate Fishery';
const AMOUNT = 3141.59;
const LAST4 = '8' + '264';
const FILING_REF = 'VR' + '5530917';
const PROPOSED_REF = 'PAY' + '8812046';
const DISCLOSED_REF = 'EC' + '7140362';
const JOURNAL_WORD = 'Wrenfield';
const JOURNAL_EVIDENCE = 'WR' + '-55821';
const SIGNER = 'Morwenna Trevaskis';
const NOTE_WORD = 'Quarrybank';
const OFFICE = '14 Tolvaddon Row, Penrynvale, DN55 1PT';

/** Every value the persona would not want published. */
const SECRETS = [OWNER, 'Penhallow', FRIEND, 'T KERRIDGE', EMPLOYER, PAYE, PAYROLL, COMPANY_NO, PAYEE, '3141.59', LAST4, '1991-03-07', FILING_REF, PROPOSED_REF];

const tx = (id: string, date: string, amount: number, description: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id, accountId: 'joint', date, amount, currency: 'GBP', description, source: {}, ...extra });

function writePersona(dir: string): void {
  const w = (file: string, data: unknown) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), typeof data === 'string' ? data : JSON.stringify(data));
  };
  w('meta.json', { format: 'finance', version: 7 });
  w('profile.json', { name: OWNER, dateOfBirth: '1991-03-07' });
  w('people.json', { people: [{ id: 'tamsin', name: FRIEND, names: ['T KERRIDGE'], createdAt: stamp, updatedAt: stamp }, { id: 'jo', name: 'Jo Baker', names: ['MR J JONES'], createdAt: stamp, updatedAt: stamp }] });
  w('accounts.json', {
    accounts: [
      { id: 'joint', name: 'Monzo Current Account', type: 'current', last4: LAST4, aliases: ['Penhallow Household Pot'], createdAt: stamp, updatedAt: stamp },
      { id: 'saver', name: 'Chase Saver', type: 'savings', aliases: [], createdAt: stamp, updatedAt: stamp },
      { id: 'bw-bank', name: 'Business Account', type: 'current', companyId: 'bw', includeInNetWorth: false, aliases: [], createdAt: stamp, updatedAt: stamp },
    ],
  });
  // The company's own rows and journals: small figures a general amount would leave out, and a journal's words.
  w('transactions/bw-bank/2025.jsonl', `${JSON.stringify({ id: 'tx_00000000000000b1', accountId: 'bw-bank', date: '2025-06-03', amount: -316, currency: 'GBP', description: 'HOSTING', source: {}, books: { lines: [{ ledger: 'software-hosting', amount: -271 }, { ledger: 'vat', amount: -45 }], setBy: 'user' } })}\n`);
  w('journals.jsonl', `${JSON.stringify({ id: 'jnl_0000000000b1', companyId: 'bw', date: '2025-06-30', memo: `${JOURNAL_WORD} retainer accrued for April Monday`, evidence: `Invoice ${JOURNAL_EVIDENCE}`, priorPeriodAdjustment: { forPeriodId: '2025-02-28', reason: 'The Gwennapburrow survey was billed late' }, lines: [{ ledger: 'accrued-income', amount: 612 }, { ledger: 'turnover', amount: -612 }], createdBy: 'owner', createdAt: stamp, updatedAt: stamp })}\n`);
  w('proposals/2025/prop_20250701_120000_ab13.json', { id: 'prop_20250701_120000_ab13', status: 'applied', changes: [{ key: 'a', kind: 'add_journal', why: 'Payroll.', company: 'bw', journal: { date: '2025-06-30', memo: 'June pay', lines: [{ ledger: 'directors-salaries', amount: 433 }, { ledger: 'paye', amount: -433 }] } }] });
  w('employments.json', { employments: [{ id: 'qf', employer: EMPLOYER, aliases: ['QUILLFEATHER'], payeReference: PAYE, payrollNumbers: [PAYROLL], createdAt: stamp, updatedAt: stamp }] });
  w('companies.json', {
    companies: [
      {
        id: 'bw',
        name: 'Bramblecote Widgets Ltd',
        number: COMPANY_NO,
        valuations: [{ asOf: '2025-11-30', method: 'yours', value: 2718.28 }],
        // Its books: a filing's reference and its small figures (VAT boxes, micro-entity lines, tax).
        books: {
          incorporatedOn: '2023-02-06',
          // Its figures for Corporation Tax: those brought forward and the AIA allocated to it.
          taxBroughtForward: { mainPool: 412.66, tradingLosses: 563, tradingLossesBefore2017: 281.37 },
          aiaAllocated: [{ periodEnd: '2025-02-28', amount: 7417 }],
          // What the owner confirmed for its accounts: a commitment in words with its total, an advance's terms and what was written off.
          employees: [{ periodEnd: '2025-02-28', average: 3 }],
          accountsNotes: [{ periodEnd: '2025-02-28', commitments: { text: `A lease of the ${NOTE_WORD} unit to March 2029`, amount: 8423 }, directors: { none: true }, advances: { interest: '2.75% a year on the balance', conditions: 'secured on the director’s Wherrymoor boat, repayable by 2027', writtenOff: 517.25 }, signingDirector: 'Peverell Nancarrow', registeredOffice: '3 Zelahmoor Rise, Penrynvale', principalActivities: 'Restoring Tregellasmoor harmoniums' }],
          dividends: [{ id: 'div_000000000001', declaredOn: '2025-02-01', shareClass: 'Ordinary', sharesHeld: 10, ratePerShare: 87.3, totalAmount: 873, shareholders: [{ name: 'Demelza Chenhalls', shares: 7, amount: 611.1 }, { name: 'Cador Rosewarne', shares: 3, amount: 261.9 }], directorName: 'Loveday Trezise', meetingLocation: 'Boscarnhall House', interimOrFinal: 'interim', note: 'Agreed over tea at Kestlemerris' }],
          filings: [
            { id: 'fil_000000000001', kind: 'vat', periodStart: '2025-01-01', periodEnd: '2025-03-31', filedOn: '2025-04-20', reference: FILING_REF, figures: { vatDueSales: 813.27, vatDueAcquisitions: 0, totalVatDue: 813.27, vatReclaimedCurrPeriod: 96.4, netVatDue: 716.87, totalValueSalesExVAT: 4066, totalValuePurchasesExVAT: 482, totalValueGoodsSuppliedExVAT: 0, totalAcquisitionsExVAT: 0 }, corrections: [{ periodEnd: '2024-12-31', amount: 286.43 }], disclosed: { on: '2025-05-02', amount: 1371, reference: DISCLOSED_REF } },
            { id: 'fil_000000000002', kind: 'accounts', periodEnd: '2024-02-29', filedOn: '2024-10-01', figures: { B: 637, C: 2911, E: 450, K: 3098 }, approvedOn: '2024-09-20', approvedBy: SIGNER, registeredOffice: OFFICE },
            { id: 'fil_000000000003', kind: 'ct600', periodEnd: '2024-02-29', filedOn: '2024-10-01', reference: 'CT600', figures: { taxPayable: 341.75 } },
          ],
          updatedAt: stamp,
        },
        createdAt: stamp,
        updatedAt: stamp,
      },
    ],
  });
  // A decided proposal that recorded a filing, with the company as it was before.
  w('proposals/2025/prop_20250501_120000_ab12.json', {
    id: 'prop_20250501_120000_ab12',
    status: 'applied',
    changes: [{ key: 'a', kind: 'add_filing', why: 'Its filing history.', company: 'bw', filing: { kind: 'ct-payment', periodEnd: '2025-02-28', filedOn: '2025-11-20', reference: PROPOSED_REF, figures: { amount: 1287.35 } } }],
    before: { transactions: [], accounts: [], companies: [{ id: 'bw', name: 'Bramblecote Widgets Ltd', books: { incorporatedOn: '2023-02-06', filings: [{ id: 'fil_000000000009', kind: 'accounts', periodEnd: '2023-02-28', filedOn: '2023-11-01', figures: { K: 1863 } }] } }] },
  });
  w('agreements.json', { agreements: [{ id: 'room', name: 'Gorsehill Hall room, 2025/26', counterparty: 'University of Exampleshire', category: 'rent', from: '2025-09-20', payments: [{ due: '2025-10-01', amount: 1618.03 }], createdAt: stamp, updatedAt: stamp }] });
  w(
    'transactions/joint/2026.jsonl',
    [
      tx('tx_0000000000000001', '2026-01-02', -AMOUNT, 'FPO MOORGATE FISHERY REF 7781', { payee: PAYEE }),
      tx('tx_0000000000000002', '2026-01-03', -12.34, 'TESCO STORES 3297', { payee: 'Tesco' }),
      tx('tx_0000000000000003', '2026-01-04', -1500, 'Cheque paid in', { payee: 'Cheque paid in' }),
      tx('tx_0000000000000004', '2026-01-05', -45.67, 'SMALL THING'),
    ].join('\n') + '\n',
  );
  // What the owner wrote: money set aside, rules, notes, plans, receipts and a return's answers.
  w('earmarks.json', {
    everyday: ['joint'],
    setAside: [],
    pots: [{ id: 'flat', name: 'Half of the Brackenridge deposit', purpose: 'Held for Osgood Thistlewick', start: '2026-01-01', opening: 1234.56, carried: { one: 871.13 }, checks: [{ at: stamp, setAside: 1467.89, spendable: 20 }], rules: [{ id: 'one', name: 'Rent', effect: 'use', text: { field: 'description', op: 'contains', value: 'EXAMPLE LETTINGS ZORVEL' }, portion: { upTo: 613.37 }, note: 'Agreed with Ptolemy Wexcombe' }] }],
    decisions: { tx_0000000000000001: { pot: 'flat', parts: [{ effect: 'use', amount: 407.31 }], reason: 'Paid back to Isolde Marchbanksy', seen: { accountId: 'joint', date: '2026-01-02', amount: -3141.59 }, decidedAt: stamp } },
    updatedAt: stamp,
  });
  w('rules.json', {
    rules: [
      { id: 'rule_a', name: 'Exercise', match: { field: 'description', op: 'contains', value: 'ZEPHYRINE PILATES' }, set: { category: 'fitness', payee: 'Zephyrine Studio' } },
      { id: 'rule_b', match: { field: 'description', op: 'contains', value: 'TESCO STORES' }, set: { category: 'groceries' } },
      { id: 'rule_c', match: { field: 'description', op: 'regex', value: '^QUX(ZORB|LANT)' }, set: { category: 'groceries', payee: 'Google Workspace' } },
    ],
  });
  w('notes.jsonl', `${JSON.stringify({ id: 'note_0000000000000001', text: 'I lent Peregrine Vantongeren £2,460.75 for the unrefactored boat.', proposals: [{ key: 'a', type: 'context', record: { kind: 'fact', statement: 'Lent to Vantongeren of Skelderwick', detail: { amount: 2460.75 } }, explanation: 'x' }] })}\n`);
  w('context.jsonl', `${JSON.stringify({ id: 'ctx_0000000000000001', kind: 'plan', statement: 'We plan to move to Little Quernmoor', detail: { annualAmount: 31873, attributes: { policyNumber: 'ZX-90417' } } })}\n`);
  w('goals.json', { goals: [{ id: 'g', name: 'Garden for Ermintrude', notes: 'Ask Bartholomeus Quigglestone', targetAmount: 7431, accountIds: [], createdAt: stamp, updatedAt: stamp }] });
  w('categories.json', { categories: [{ id: 'groceries', name: 'Groceries', kind: 'expense' }, { id: 'transport', name: 'Taxis & ride-hailing', kind: 'expense' }, { id: 'own', name: 'Trips to Wexelby', kind: 'expense' }] });
  w('actions.json', { actions: [{ key: 'a', what: 'Pay back Lavinia Thornquill', why: 'She is owed £1,283.61', kind: 'money', closed: { month: '2026-09', reason: 'Settled with Ravensmoor' }, decision: { status: 'done', at: stamp, note: 'Paid by Drusilla Pennyfeather' }, evidence: [{ type: 'account', id: 'joint', label: 'Held at Crumbleholme' }] }] });
  w('coverage.json', { confirmations: [{ id: 'cov_000000000001', accountId: 'joint', from: '2026-01-01', to: '2026-02-01', note: 'Checked with Hepzibah Oldroyde', evidence: { opening: { amount: 1739.27 } }, confirmedAt: stamp }] });
  w(
    'assumptions.jsonl',
    [
      { id: 'asm_0000000000000001', key: 'return.expected', value: 0.05, source: 'What Montague Fairweathersby says', rationale: 'His fund at Skelthorpe', provenance: { setBy: 'owner' } },
      { id: 'asm_0000000000000002', key: 'statePension.annual', value: 11973.4, source: 'Zorbanque outlook, Aug 2026', rationale: 'Published by Zorbanque', provenance: { setBy: 'agent' } },
    ]
      .map((a) => JSON.stringify(a))
      .join('\n'),
  );
  w('receipts.jsonl', `${JSON.stringify({ id: 'rct_0000000000000001', transactionId: 'tx_0000000000000001', reading: { model: 'm', merchant: 'Obadiah Fenwright Joinery', total: 2347.18, lines: [{ description: 'Oak staircase for Drumlacken House', amount: -1919.45 }], notes: ['Signed by Fenwright'] } })}\n`);
  w('returns.json', { returns: [{ id: '2025-26', taxYear: '2025/26', entries: { 'TR1:utr': { value: '55501 ' + '73920', updatedAt: stamp }, 'SA102:1': { value: 28417, note: 'From Halloran Wimpole', updatedAt: stamp }, 'q:one': { value: true, updatedAt: stamp } }, updatedAt: stamp }] });
  w('cgt.json', { adjustments: [{ id: 'cga_000000000001', kind: 'opening_pool', instrumentKey: 'symbol:EXA', asOf: '2024-04-06', units: 87.65432, allowableCostGbp: 6413.27, note: 'From Tarrowmere Nominees', createdAt: stamp, updatedAt: stamp }] });
  w('holdings/joint.jsonl', JSON.stringify({ id: 'hld_0000000000000001', accountId: 'joint', date: '2026-01-31', holdings: [{ name: 'Example Global Index', units: 123.4567, value: 4321.0 }], totalValue: 4321.0, createdAt: stamp }) + '\n');
}

let tmp: string;
let dataDir: string;
let denylist: Denylist;

/** A process environment that sees none of the owner's settings, caches or git configuration. */
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = path.join(tmp, 'home');
  const { FINANCE_DATA_DIR: _data, CLAUDE_PROJECT_DIR: _project, ...rest } = process.env;
  return {
    ...rest,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function run(args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string> } = {}) {
  const r = spawnSync('node', [GUARD, ...args], { cwd: opts.cwd ?? tmp, input: opts.input ?? '', env: env(opts.env), encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

function expectMasked(text: string): void {
  for (const s of SECRETS) expect(text.toLowerCase()).not.toContain(s.toLowerCase());
}

function newRepo(name: string): { repo: string; git: (...args: string[]) => string } {
  const repo = path.join(tmp, name);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: env(), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  git('config', 'commit.gpgsign', 'false');
  // The repository runs the guard from its own checkout: link this one's.
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  execFileSync('ln', ['-s', path.join(ROOT, 'scripts/leak-guard.ts'), path.join(repo, 'scripts/leak-guard.ts')]);
  execFileSync('ln', ['-s', path.join(ROOT, 'scripts/leak-guard'), path.join(repo, 'scripts/leak-guard')]);
  writeFileSync(path.join(repo, 'README.md'), '# Example\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'start');
  return { repo, git };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'leak-guard-'));
  mkdirSync(path.join(tmp, 'home'), { recursive: true });
  writeFileSync(path.join(tmp, 'home', '.gitconfig'), '');
  dataDir = path.join(tmp, 'persona');
  writePersona(dataDir);
  denylist = (await buildDenylist(dataDir)).denylist;
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

// ─── Text ────────────────────────────────────────────────────────────────────────────────────────

describe('matching text', () => {
  it('matches whole tokens only, in any case and any whitespace, with ’ read as \'', () => {
    const re = new RegExp(bounded(trieSource([tokenKey('Orla Penhallow'), tokenKey("o'neill"), tokenKey('Penhallow')])!), 'gu');
    const find = (s: string) => [...tokenKey(s).matchAll(re)].map((m) => m[0]);
    expect(find('paid ORLA   PENHALLOW today')).toEqual(['orla penhallow']);
    expect(find('orla\npenhallow')).toEqual(['orla penhallow']);
    expect(find('O’Neill')).toEqual(["o'neill"]);
    expect(find('penhallows penhallowe xpenhallow')).toEqual([]);
    expect(find('(penhallow)')).toEqual(['penhallow']);
  });

  it('masks every word but its first character, and a number but its first digit', () => {
    expect(mask('Orla Penhallow')).toBe('O*** P********');
    expect(mask('£23,456.78')).toBe('£2*,***.**');
    expect(mask('AB 12 34 56 C')).toBe('A* ** ** ** *');
  });

  it('knows a name by its words, and camelCase by where each part came from', () => {
    expect(['Jo-Bloggs', 'jo_bloggs', 'jo%20bloggs', ' jo +  bloggs '].map(wordKey)).toEqual(Array.from({ length: 4 }, () => 'jo bloggs'));
    const text = 'x joBloggsPAYERef y';
    const split = splitCamel(text)!;
    expect(split.text).toBe('x jo Bloggs PAYE Ref y');
    for (const word of ['x', 'jo', 'Bloggs', 'PAYE', 'Ref', 'y']) expect(text.slice(split.origin(split.text.indexOf(word))).startsWith(word), word).toBe(true);
    expect(splitCamel('plain words, SHOUTING')).toBeUndefined();
  });

  it('reads globs with ** across directories', () => {
    expect(globToRegExp('eval/**').test('eval/a/b.ts')).toBe(true);
    expect(globToRegExp('tests/*.ts').test('tests/a/b.ts')).toBe(false);
    expect(globToRegExp('**/x.md').test('x.md')).toBe(true);
  });
});

// ─── The denylist ────────────────────────────────────────────────────────────────────────────────

describe('the denylist', () => {
  const has = (value: string) => denylist.tokens.find(([k]) => k === tokenKey(value))?.[1];

  it('collects names, jobs, references and payees from the data', () => {
    expect(has(OWNER)).toBe('owner-name');
    expect(has('Penhallow')).toBe('owner-name');
    expect(has(FRIEND)).toBe('person');
    expect(has('T KERRIDGE')).toBe('person');
    expect(has(EMPLOYER)).toBe('employer');
    expect(has('Quillfeather')).toBe('employer');
    expect(has(PAYE)).toBe('paye-reference');
    expect(has(PAYE.replace('/', ' / '))).toBe('paye-reference');
    expect(has(PAYROLL)).toBe('payroll-number');
    expect(has(COMPANY_NO)).toBe('company-number');
    expect(has('University of Exampleshire')).toBe('agreement');
    expect(has(PAYEE)).toBe('payee');
    expect(has('Penhallow Household Pot')).toBe('account');
    for (const v of ['1991-03-07', '07/03/1991', '7 March 1991', '7 Mar 1991']) expect(has(v)).toBe('date-of-birth');
    expect(denylist.last4).toContain(LAST4);
    expect(denylist.units).toContain('123.4567');
  });

  it('leaves out generic and public names: products, chains and bank wording', () => {
    expect(has('Monzo Current Account')).toBeUndefined();
    expect(has('Chase Saver')).toBeUndefined();
    expect(has('Tesco')).toBeUndefined();
    expect(has('Cheque paid in')).toBeUndefined();
  });

  it('collects a company’s filings: references, and figures at a small company’s threshold', () => {
    expect(has(FILING_REF)).toBe('filing-reference');
    // A form's name is everyone's, not a reference.
    expect(has('CT600')).toBeUndefined();
    // VAT boxes with pence, and whole pounds from £250 a general amount would leave out.
    expect(denylist.amounts).toEqual(expect.arrayContaining(['813.27', '716.87', '4066.00', '482.00', '637.00', '2911.00', '3098.00', '341.75']));
    // Round figures, small ones and placeholders are not telling.
    for (const a of ['96.40', '450.00', '0.00']) expect(denylist.amounts).not.toContain(a);
    expect(distinctiveCompanyAmount(250)).toBeUndefined();
    expect(distinctiveCompanyAmount(251)).toBe('251.00');
    expect(distinctiveCompanyAmount(249)).toBeUndefined();
    expect(distinctiveCompanyAmount(2024)).toBeUndefined();
    expect(distinctiveCompanyAmount(777)).toBeUndefined();
    expect(distinctiveCompanyAmount(-1234.5)).toBe('1234.50');
    // From decided proposals too: an add_filing change's, and the companies as they were before.
    expect(has(PROPOSED_REF)).toBe('filing-reference');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['1287.35', '1863.00']));
    // A VAT return's corrections of earlier errors, and its errors reported separately with HMRC's reference.
    expect(denylist.amounts).toEqual(expect.arrayContaining(['286.43', '1371.00']));
    expect(has(DISCLOSED_REF)).toBe('filing-reference');
    // Its books' figures for Corporation Tax, at the same threshold.
    expect(denylist.amounts).toEqual(expect.arrayContaining(['412.66', '563.00', '281.37', '7417.00']));
    // The director who signed accounts filed, by name and surname; the words and totals of its accounts notes.
    expect(has(SIGNER)).toBe('person');
    expect(has('Trevaskis')).toBe('person');
    expect(has(NOTE_WORD)).toBe('filing-note');
    expect(has(`A lease of the ${NOTE_WORD} unit to March 2029`)).toBe('filing-note');
    expect(has('secured on the director’s Wherrymoor boat, repayable by 2027')).toBe('filing-note');
    // An advance's conditions word by word, as the other notes are.
    expect(has('Wherrymoor')).toBe('filing-note');
    // The registered office on accounts filed: whole, its parts and its own words.
    expect(has(OFFICE)).toBe('place');
    expect(has('14 Tolvaddon Row')).toBe('place');
    expect(has('Tolvaddon')).toBe('place');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['8423.00', '517.25']));
    // The approval given before filing, its dividends' names, place, note and totals, and why an earlier period was put right.
    for (const name of ['Peverell Nancarrow', 'Demelza Chenhalls', 'Rosewarne', 'Loveday Trezise']) expect(has(name)).toBe('person');
    expect(has('Zelahmoor')).toBe('place');
    expect(has('Restoring Tregellasmoor harmoniums')).toBe('filing-note');
    expect(has('Boscarnhall House')).toBe('place');
    expect(has('Kestlemerris')).toBe('filing-note');
    expect(has('Gwennapburrow')).toBe('journal');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['873.00', '611.10', '261.90']));
    const found = new Scanner({ denylist, allow: new Allowlist('') }).scanText('src/x.ts', `const lineB = 637;\nconst ref = '${FILING_REF}';\n`);
    expect(found.map((f) => `${f.line}:${f.rule}`)).toEqual(['1:amount', '2:filing-reference']);
  });

  it('collects a company’s ledger: its own rows’ figures and journals’ at a small company’s threshold, and a journal’s words', () => {
    expect(denylist.amounts).toEqual(expect.arrayContaining(['316.00', '271.00', '612.00', '433.00']));
    // A row of yours that small is not telling, nor a round company figure.
    expect(denylist.amounts).not.toContain('45.00');
    expect(has(JOURNAL_WORD)).toBe('journal');
    expect(has('April')).toBeUndefined();
    expect(has('Monday')).toBeUndefined();
    expect(has(`Invoice ${JOURNAL_EVIDENCE}`)).toBe('journal');
    expect(has('June pay')).toBeUndefined();
  });

  it.skipIf(!hasWordList())('collects a surname no dictionary has on its own, and leaves out one that is also a word or everyone’s', () => {
    expect(has('Kerridge')).toBe('person');
    expect(has('Jo Baker')).toBe('person');
    for (const common of ['Baker', 'Jones']) expect(has(common), common).toBeUndefined();
  });

  // One word is only taken when a dictionary can say it is not an ordinary one.
  it.skipIf(!hasWordList())('collects the names in what you wrote, and no ordinary or public word', () => {
    expect(has('Tarrowmere')).toBe('capital gains');
    for (const w of ['Brackenridge', 'Thistlewick', 'Zorvel', 'Wexcombe', 'Marchbanksy']) expect(has(w), w).toBe('earmark');
    for (const w of ['Vantongeren', 'Skelderwick']) expect(has(w), w).toBe('note');
    expect([has('Quernmoor'), has('Fenwright'), has('Wimpole')]).toEqual(['context', 'receipt', 'return']);
    expect([has('Quigglestone'), has('Wexelby'), has('Oldroyde'), has('Skelthorpe')]).toEqual(['goal', 'category', 'coverage', 'assumption']);
    for (const w of ['Thornquill', 'Ravensmoor', 'Pennyfeather', 'Crumbleholme']) expect(has(w), w).toBe('action');
    // An agent's assumption rests on what is published, so its words are no one's.
    for (const v of ['Exercise', 'Workspace', 'unrefactored', 'Deposit', 'Zorbanque', 'Groceries']) expect(has(v), v).toBeUndefined();
  });

  it('collects what you wrote: money set aside, rules, notes, plans, receipts and a return', () => {
    expect(has('Half of the Brackenridge deposit')).toBe('earmark');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['1234.56', '871.13', '1467.89', '613.37', '407.31']));

    expect(has('ZEPHYRINE PILATES')).toBe('rule');
    expect(has('Zephyrine Studio')).toBe('rule');
    // A chain's, a pattern's or a public name's words are no one's.
    for (const v of ['TESCO STORES', 'Google Workspace', '^QUX(ZORB|LANT)']) expect(has(v), v).toBeUndefined();

    expect(has('ZX-90417')).toBe('identifier');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['2460.75', '31873.00']));

    expect(has('Obadiah Fenwright Joinery')).toBe('receipt');
    expect(has('Oak staircase for Drumlacken House')).toBe('receipt');
    expect(denylist.amounts).toEqual(expect.arrayContaining(['2347.18', '1919.45']));

    expect(has('Garden for Ermintrude')).toBe('goal');
    expect(has('Trips to Wexelby')).toBe('category');
    expect(has('Pay back Lavinia Thornquill')).toBe('action');
    expect(has('Checked with Hepzibah Oldroyde')).toBe('coverage');
    expect(has('What Montague Fairweathersby says')).toBe('assumption');
    expect(has('Taxis & ride-hailing')).toBeUndefined();
    expect(denylist.amounts).toEqual(expect.arrayContaining(['7431.00', '1283.61', '1739.27', '11973.40']));

    expect(has('55501 ' + '73920')).toBeDefined();
    expect(denylist.amounts).toContain('28417.00');
    expect(denylist.amounts).toContain('6413.27');
    expect(denylist.units).toContain('87.65432');
    expect(has('From Tarrowmere Nominees')).toBe('capital gains');
  });

  it('keeps distinctive amounts only', () => {
    expect(denylist.amounts).toEqual(expect.arrayContaining(['3141.59', '2718.28', '1618.03', '4321.00']));
    expect(distinctiveAmount(-45.67)).toBeUndefined();
    expect(distinctiveAmount(1500)).toBeUndefined();
    expect(distinctiveAmount(2026)).toBeUndefined();
    expect(distinctiveAmount(1234)).toBe('1234.00');
    expect(distinctiveAmount(150.5)).toBe('150.50');
    expect(distinctiveAmount(9999)).toBeUndefined();
    expect(distinctiveAmount(999.99)).toBeUndefined();
    expect(distinctiveAmount(487.65)).toBe('487.65');
  });
});

// ─── Scanning ────────────────────────────────────────────────────────────────────────────────────

describe('scanning', () => {
  const scanner = () => new Scanner({ denylist, allow: new Allowlist('') });
  const rules = (text: string, s = scanner(), file = 'src/x.ts') => s.scanText(file, text).map((f) => `${f.line}:${f.category}/${f.rule}`);

  it('finds a name however its words are joined: a slug, an identifier, a URL', () => {
    const forms = ['tamsin-kerridge', 'tamsin_kerridge', 'TAMSIN_KERRIDGE_ID', 'tamsinKerridge', 'getTamsinKerridgePot()', 'TamsinKerridge', '?q=Tamsin%20Kerridge', '?q=tamsin+kerridge', 'name%3DTamsin%20Kerridge', 'Tamsin  -  Kerridge', 'tamsin\nkerridge', 'tamsin.kerridge', 'tamsin.kerridge@', 'tamsin%2Dkerridge', 'tamsin%5Fkerridge', 'tamsin%2Bkerridge', 'tamsin%2ekerridge', 'Tamsin–Kerridge', 'Tamsin — Kerridge', 'Tamsin\u2011Kerridge', 'Tamsin\u2212Kerridge'];
    for (const f of forms) expect(rules(`const a = 1;\nx = "${f}"`), f).toContain('2:denylist/person');
    for (const f of ['orla-penhallow', 'orlaPenhallow', 'moorgate_fishery', 'moorgateFishery', 'quillfeather-analytics-ltd', 'Zephyrine%20Pilates']) expect(rules(f), f).not.toEqual([]);
    // One finding for one place, masked as it was written.
    const [found, ...more] = scanner().scanText('src/x.ts', 'const pot = moorgateFishery;');
    expect([found!.masked, more]).toEqual(['m**************', []]);
    expect(scanner().scanText('src/x.ts', 'a\nb\nlet joBakerPot = 1;')[0]).toMatchObject({ line: 3, masked: 'j******' });
  });

  it('is not put off by characters that show nothing', () => {
    for (const z of ['\u200b', '\u200c', '\u200d', '\ufeff', '\u2060', '\u00ad']) {
      expect(rules(`one\nTamsin${z} Kerridge`), JSON.stringify(z)).toContain('2:denylist/person');
      expect(rules(`Penh${z}allow`), JSON.stringify(z)).toEqual(['1:denylist/owner-name']);
      expect(rules(`31${z}41.59`), JSON.stringify(z)).toEqual(['1:denylist/amount']);
    }
  });

  it('finds a name whose words only such a character parts, or that text direction marks run through', () => {
    for (const z of ['\u200b', '\u2060', '\ufeff', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\u061c', '\u034f', '\ufe0f', '\u2062']) {
      expect(rules(`one\nTamsin${z}Kerridge`), JSON.stringify(z)).toContain('2:denylist/person');
      expect(rules(`one\nTamsin${z}${z} Ker${z}ridge`), JSON.stringify(z)).toContain('2:denylist/person');
      expect(rules(`get${z}TamsinKerridge`), JSON.stringify(z)).toContain('1:denylist/person');
    }
    expect(scanner().scanText('src/x.ts', 'moorgate\u200bfishery').map((f) => f.masked)).toEqual(['m******* f******']);
  });

  it('leaves words alone that only have a name’s letters, or some of its words', () => {
    for (const text of ['Tamsin', 'jo_bakery', 'joBakery', 'moorgate line, fishery', 'moorgate/fishery', 'kerridges', 'pilates-class', 'a deposit for the flat']) expect(rules(text), text).toEqual([]);
  });

  it('allows a term however it is written, by the same words', () => {
    const allow = new Allowlist('Moorgate Fishery\ndocs/**:Jo Baker\n');
    const s = new Scanner({ denylist, allow });
    expect(rules('moorgateFishery moorgate-fishery Moorgate Fishery', s)).toEqual([]);
    expect(rules('jo-baker', s, 'docs/a.md')).toEqual([]);
    expect(rules('jo-baker', s, 'src/a.ts')).toEqual(['1:denylist/person']);
  });

  it('finds amounts however they are written, but not inside other numbers', () => {
    expect(rules('a = 3141.59\nb = "£3,141.59"\nc = -3141.59\nd = 2718.28')).toEqual(['1:denylist/amount', '2:denylist/amount', '3:denylist/amount', '4:denylist/amount']);
    expect(rules('v1.3141.59 13141.59 3141.591 3141.5')).toEqual([]);
    expect(rules('x = 1618.03 y = 4321')).toEqual(['1:denylist/amount', '1:denylist/amount']);
  });

  it('counts a last-4 only where one is meant', () => {
    expect(rules(`card ending ${LAST4}`)).toEqual(['1:denylist/last4']);
    expect(rules(`**** ${LAST4}`)).toEqual(['1:denylist/last4']);
    expect(rules(`retry ${LAST4} times`)).toEqual([]);
  });

  it('reads holdings units', () => {
    expect(rules('units: 123.4567')).toEqual(['1:denylist/units']);
  });

  it('applies the allowlist, everywhere or by path', () => {
    const allow = new Allowlist(`# comment\n${PAYEE}\nLICENSE:${OWNER}\n`);
    const s = new Scanner({ denylist, allow });
    expect(rules(`${PAYEE}`, s)).toEqual([]);
    expect(rules(`© ${OWNER}`, s, 'LICENSE')).toEqual([]);
    expect(rules(`© ${OWNER}`, s, 'README.md')).toEqual(['1:denylist/owner-name']);
    expect(rules(`LICENSE:${OWNER}`, s, '.leakguard-allow')).toEqual([]);
  });

  it('reads extras: tokens, patterns, and head-only entries a history scan leaves out', () => {
    const extras = parseExtras('# mine\nhome.example.lan\nre:flat \\d+[a-z]? lark rise\nhead:oldbox\n');
    expect(rules('ssh home.example.lan', new Scanner({ extras }))).toEqual(['1:extra/token']);
    expect(rules('Flat 4b Lark Rise', new Scanner({ extras }))).toEqual(['1:extra/pattern']);
    expect(rules('on oldbox', new Scanner({ extras }))).toEqual(['1:extra/token']);
    expect(rules('on oldbox', new Scanner({ extras, history: true }))).toEqual([]);
  });
});

// ─── Patterns ────────────────────────────────────────────────────────────────────────────────────

/** A card number with its Luhn check digit, so none is written out here. */
function withLuhn(body: string): string {
  for (let d = 0; d <= 9; d++) if (luhn(body + d)) return body + d;
  throw new Error('unreachable');
}

/** A GB IBAN with valid check digits, made at run time. */
function iban(bban: string): string {
  for (let c = 2; c <= 98; c++) {
    const candidate = `GB${String(c).padStart(2, '0')}${bban}`;
    if (ibanValid(candidate)) return candidate;
  }
  throw new Error('unreachable');
}

describe('built-in patterns', () => {
  const found = (text: string) => scanPatterns(text).map((h) => h.rule);

  it('finds NI numbers with a valid prefix, but not HMRC’s examples', () => {
    expect(found(['JK', '12', '34', '56', 'D'].join(' '))).toEqual(['ni-number']);
    expect(found(['GB', '12', '34', '56', 'D'].join(''))).toEqual([]);
    expect(found(['QQ', '123456', 'C'].join(''))).toEqual([]);
  });

  it('finds card numbers that pass Luhn, but not test numbers or timestamps', () => {
    expect(found(withLuhn('453201511283036'))).toEqual(['card-number']);
    expect(found(withLuhn('453201511283036').replace(/(\d{4})(?=\d)/g, '$1 '))).toEqual(['card-number']);
    expect(found(['4242', '4242', '4242', '4242'].join(''))).toEqual([]);
    expect(found(withLuhn('175908360000'))).toEqual([]);
    expect(found('20260903120000')).toEqual([]);
  });

  it('finds IBANs that pass mod 97 and sort codes beside account numbers', () => {
    expect(found(iban('NWBK60161331926801'))).toEqual(['iban']);
    expect(found(`sort ${['20', '31', '55'].join('-')} account ${'4123' + '4567'}`)).toEqual(['sort-code-account']);
    expect(found(`${['12', '34', '56'].join('-')} ${'1234' + '5678'}`)).toEqual([]);
  });

  it('finds emails outside example domains, tailnet addresses and postcodes', () => {
    expect(found(['olly', 'mail.co.uk'].join('@'))).toEqual(['email']);
    expect(found('dev@example.com x@y.test')).toEqual([]);
    // GitHub's own address on its merges, but not anyone else's at github.com.
    expect(found('noreply@github.com')).toEqual([]);
    expect(found(['someone', 'github.com'].join('@'))).toEqual(['email']);
    expect(found(['100', '88', '1', '2'].join('.'))).toEqual(['tailnet-address']);
    expect(found(['100', '100', '100', '100'].join('.'))).toEqual([]);
    expect(found(['fd7a', '115c', 'a1e0', '', '8a', '1'].join(':'))).toEqual(['tailnet-address']);
    expect(found(`${['fd7a', '115c', 'a1e0'].join(':')}::/48 and ${['fd7a', '115c', 'a1e0'].join(':')}:`)).toEqual([]);
    expect(found(['YO10', '5DD'].join(' '))).toEqual(['postcode']);
  });

  it('finds PAYE references, but not ones in the documentation offices', () => {
    expect(found(PAYE)).toEqual(['paye-reference']);
    expect(found(['123', 'AB456'].join('/'))).toEqual([]);
  });
});

// ─── The command ─────────────────────────────────────────────────────────────────────────────────

describe('the command', () => {
  it('reports masked findings and exits 1, or 0 when clean', () => {
    const dirty = run(['--stdin', '--path', 'tests/x.test.ts', '--data', dataDir], { input: `const who = '${OWNER}'; // paid ${PAYEE} £3,141.59\n` });
    expect(dirty.code).toBe(1);
    expect(dirty.out).toMatch(/tests\/x\.test\.ts:1 \[denylist\/owner-name\] O\*\*\* P\*{8}/);
    expectMasked(dirty.all);
    const clean = run(['--stdin', '--path', 'x.ts', '--data', dataDir], { input: 'const who = "Alex Example";\n' });
    expect(clean.code).toBe(0);
  });

  it('caches the denylist outside any repository, readable only by you', () => {
    run(['--rebuild', '--data', dataDir]);
    const cache = path.join(tmp, 'home', '.cache', 'finance', 'leak-denylist.json');
    expect(statSync(cache).mode & 0o777).toBe(0o600);
    const repo = newRepo('cache-repo').repo;
    const inside = run(['--rebuild', '--data', dataDir], { env: { XDG_CACHE_HOME: path.join(repo, '.cache') } });
    expect(inside.code).toBe(2);
    expect(inside.err).toMatch(/refusing to write the denylist inside a git repository/);
    // In a git hook, GIT_DIR is set: the cache outside the repository is still outside it.
    expect(run(['--rebuild', '--data', dataDir], { env: { GIT_DIR: path.join(repo, '.git') } }).code).toBe(0);
  });

  it('offers address candidates from the readings for the extras file, and prints none of them', () => {
    const postcode = ['YO10', '5DD'].join(' ');
    mkdirSync(path.join(dataDir, 'imports', '2026'), { recursive: true });
    writeFileSync(path.join(dataDir, 'imports', '2026', 'imp_1.json'), JSON.stringify({ extraction: { raw: { printed: [{ label: 'Address', value: `12 Lark Rise, Exampleton ${postcode}` }] } } }));
    const r = run(['--deep', '--data', dataDir]);
    expect(r.code).toBe(0);
    expect(r.all).not.toContain(postcode);
    const file = path.join(tmp, 'home', '.config', 'finance', 'leak-extra.candidates.txt');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toContain(`${postcode}    # in 1 document`);
    expect(readFileSync(file, 'utf8')).toContain('12 Lark Rise');
  });

  it('runs on patterns alone without data, as CI does', () => {
    const r = run(['--stdin', '--patterns-only'], { input: `${OWNER} ${['olly', 'mail.co.uk'].join('@')}\n` });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/pattern\/email/);
    expect(r.out).not.toMatch(/owner-name/);
  });

  it('blocks a Claude Code write that holds personal data, and only inside the project', () => {
    const { repo } = newRepo('hook-repo');
    writeFileSync(path.join(repo, '.gitignore'), 'local/\n');
    const hook = (file: string, content: string, tool = 'Write') =>
      run(['--claude-hook', '--data', dataDir], { cwd: repo, env: { CLAUDE_PROJECT_DIR: repo }, input: JSON.stringify({ tool_name: tool, tool_input: { file_path: path.join(repo, file), ...(tool === 'Write' ? { content } : { old_string: 'x', new_string: content }) } }) });
    const blocked = hook('src/a.ts', `export const name = '${FRIEND}';\n`);
    expect(blocked.code).toBe(2);
    expect(blocked.err).toMatch(/src\/a\.ts:1 \[denylist\/person\] T\*{5} K\*{7}/);
    expectMasked(blocked.all);
    expect(hook('src/a.ts', `x = '${FRIEND}'`, 'Edit').code).toBe(2);
    expect(hook('src/a.ts', 'export const name = "Alex Example";\n').code).toBe(0);
    expect(hook('local/notes.md', FRIEND).code).toBe(0);
    expect(run(['--claude-hook', '--data', dataDir], { cwd: repo, env: { CLAUDE_PROJECT_DIR: repo }, input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(tmp, 'outside.md'), content: FRIEND } }) }).code).toBe(0);
  });
});

// ─── Git ─────────────────────────────────────────────────────────────────────────────────────────

describe('git modes and hooks', () => {
  /** Hooks installed in a fresh repository whose guard reads the persona. */
  function hookedRepo(name: string) {
    const r = newRepo(name);
    mkdirSync(path.join(tmp, 'home', '.config', 'finance'), { recursive: true });
    writeFileSync(path.join(tmp, 'home', '.config', 'finance', 'leak-guard.json'), JSON.stringify({ dataDir }));
    execFileSync('node', [INSTALL, '--quiet'], { cwd: r.repo, env: env() });
    return r;
  }
  const tryCommit = (git: (...a: string[]) => string, ...args: string[]) => {
    try {
      git('commit', '-q', ...args);
      return 0;
    } catch (err) {
      return (err as { status: number }).status;
    }
  };

  it('refuses a commit that adds personal data, and one whose message has it', () => {
    const { repo, git } = hookedRepo('commit-repo');
    writeFileSync(path.join(repo, 'a.ts'), `export const payee = '${PAYEE}';\n`);
    git('add', 'a.ts');
    expect(tryCommit(git, '-m', 'feat: add a')).not.toBe(0);
    writeFileSync(path.join(repo, 'a.ts'), "export const payee = 'Example Cafe';\n");
    git('add', 'a.ts');
    expect(tryCommit(git, '-m', `feat: pay ${FRIEND}`)).not.toBe(0);
    expect(tryCommit(git, '-m', 'feat: add a')).toBe(0);
    expect(git('log', '--format=%s', '-1').trim()).toBe('feat: add a');
  });

  describe('in a clone set to patterns only', () => {
    const EMAIL = ['olly', 'mail.co.uk'].join('@');
    /** Commit a file of this text, with a cache of its own: a denylist in it means the data was read. */
    const commit = (repo: string, name: string, text: string, extra: Record<string, string> = {}) => {
      const cache = path.join(tmp, `cache-${path.basename(repo)}-${name}`);
      const e = env({ XDG_CACHE_HOME: cache, ...extra });
      writeFileSync(path.join(repo, name), text);
      execFileSync('git', ['add', name], { cwd: repo, env: e });
      const r = spawnSync('git', ['commit', '-q', '-m', 'chore: add a file'], { cwd: repo, env: e, encoding: 'utf8' });
      return { ok: r.status === 0, err: r.stderr + r.stdout, readData: existsSync(path.join(cache, 'finance', 'leak-denylist.json')) };
    };

    it('commits and pushes without reading the data, still checked for patterns', () => {
      const { repo, git } = hookedRepo('patterns-repo');
      expect(commit(repo, 'a.ts', `// ${PAYEE}\n`)).toMatchObject({ ok: false, readData: true });
      git('reset', '-q');
      git('config', 'leakguard.patternsOnly', 'true');
      expect(commit(repo, 'b.ts', `// ${PAYEE}\n`)).toMatchObject({ ok: true, readData: false });
      expect(commit(repo, 'c.ts', `// ${EMAIL}\n`)).toMatchObject({ ok: false, readData: false, err: expect.stringMatching(/pattern\/email/) as string });
      git('reset', '-q');
      const remote = path.join(tmp, 'patterns-remote.git');
      git('init', '-q', '--bare', remote);
      const cache = path.join(tmp, 'cache-push');
      const push = spawnSync('git', ['push', '-q', remote, 'main'], { cwd: repo, env: env({ XDG_CACHE_HOME: cache }), encoding: 'utf8' });
      expect(push.status).toBe(0);
      expect(push.stderr).toMatch(/patterns only/);
      expect(existsSync(cache)).toBe(false);
    });

    it('goes for its worktrees, a run with the variable set, and Claude Code’s writes', () => {
      const { repo, git } = hookedRepo('patterns-env-repo');
      expect(commit(repo, 'a.ts', `// ${PAYEE}\n`, { LEAK_GUARD_PATTERNS_ONLY: '1' })).toMatchObject({ ok: true, readData: false });
      const write = () => run(['--claude-hook'], { cwd: repo, env: { CLAUDE_PROJECT_DIR: repo }, input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path.join(repo, 'x.ts'), content: PAYEE } }) }).code;
      expect(write()).toBe(2);
      git('config', 'leakguard.patternsOnly', 'true');
      expect(write()).toBe(0);
      const linked = path.join(tmp, 'patterns-linked');
      git('worktree', 'add', '-q', '-b', 'side', linked);
      expect(run(['--stdin'], { cwd: linked, input: PAYEE }).code).toBe(0);
      expect(run(['--deep'], { cwd: repo }).code).toBe(2);
    });

    it('is asked for by that clone alone, and never where the data is', () => {
      const { repo, git } = hookedRepo('patterns-default-repo');
      const scan = (extra: Record<string, string> = {}, ...args: string[]) => run(['--stdin', ...args], { cwd: repo, input: PAYEE, env: extra }).code;
      const global = path.join(tmp, 'patterns-global');
      writeFileSync(global, '[leakguard]\n\tpatternsOnly = true\n');
      expect(scan({ GIT_CONFIG_GLOBAL: global })).toBe(1);
      expect(scan({ LEAK_GUARD_PATTERNS_ONLY: '0' })).toBe(1);
      git('config', 'leakguard.patternsOnly', 'true');
      expect(scan()).toBe(0);
      expect(scan({}, '--data', dataDir)).toBe(1);
      mkdirSync(path.join(repo, 'data'));
      writeFileSync(path.join(repo, 'data', 'meta.json'), '{}\n');
      git('add', 'data');
      expect(scan({ LEAK_GUARD_PATTERNS_ONLY: '1' })).toBe(1);
    });
  });

  it('keeps a hook that was already there, and runs it after the guard', () => {
    const { repo, git } = newRepo('chain-repo');
    const hooks = path.join(repo, '.git', 'hooks');
    writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\necho chained >> "${path.join(repo, '.git', 'chained.log')}"\n`);
    chmodSync(path.join(hooks, 'pre-commit'), 0o755);
    execFileSync('node', [INSTALL, '--quiet'], { cwd: repo, env: env() });
    expect(readFileSync(path.join(hooks, 'pre-commit'), 'utf8')).toMatch(/# leak-guard hooks v\d+/);
    writeFileSync(path.join(repo, 'b.ts'), 'export {};\n');
    git('add', 'b.ts');
    expect(tryCommit(git, '-m', 'chore: b')).toBe(0);
    expect(readFileSync(path.join(repo, '.git', 'chained.log'), 'utf8')).toBe('chained\n');
  });

  it('lets the app commit its own data where code and data share a repository, but scans code there', () => {
    const { repo, git } = hookedRepo('combined-repo');
    mkdirSync(path.join(repo, 'data'));
    writeFileSync(path.join(repo, 'data', 'meta.json'), '{}\n');
    writeFileSync(path.join(repo, 'data', 'people.json'), JSON.stringify({ people: [{ name: FRIEND }] }));
    git('add', 'data');
    expect(tryCommit(git, '-m', `data: add ${FRIEND}`)).toBe(0);
    writeFileSync(path.join(repo, 'c.ts'), `// ${FRIEND}\n`);
    git('add', 'c.ts');
    expect(tryCommit(git, '-m', 'chore: c')).not.toBe(0);
    // As the app commits (src/server/git.ts): only data/, by pathspec, whatever else is staged.
    writeFileSync(path.join(repo, 'data', 'people.json'), JSON.stringify({ people: [{ name: FRIEND, names: ['T KERRIDGE'] }] }));
    git('add', '-A', '--', 'data');
    expect(tryCommit(git, '-m', `person: ${FRIEND}`, '-m', 'Committed by the finance app.', '--', 'data')).toBe(0);
    expect(git('show', '--name-only', '--format=', 'HEAD').trim()).toBe('data/people.json');
    // An empty commit is not a data commit: its message is still checked.
    git('reset', '-q');
    expect(tryCommit(git, '--allow-empty', '-m', `chore: thanks ${FRIEND}`)).not.toBe(0);
  });

  it('scans a range and a tree, and reports what a commit adds', () => {
    const { repo, git } = newRepo('range-repo');
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(path.join(repo, 'd.ts'), `export const x = 1;\nexport const y = '${PAYROLL}';\n`);
    git('add', 'd.ts');
    git('commit', '-q', '-m', `chore: d for ${FRIEND}`);
    mkdirSync(path.join(repo, 'data'));
    writeFileSync(path.join(repo, 'data', 'x.json'), '{}\n');
    writeFileSync(path.join(repo, 'statement.pdf'), '%PDF-1.4\n');
    git('add', 'data', 'statement.pdf');
    git('commit', '-q', '-m', 'chore: more');
    const range = run(['--range', `${base}..HEAD`, '--data', dataDir], { cwd: repo });
    expect(range.code).toBe(1);
    expect(range.out).toMatch(/d\.ts @\w+:2 \[denylist\/payroll-number\]/);
    expect(range.out).toMatch(/commit \w+ \(message\):1 \[denylist\/person\]/);
    expect(range.out).toMatch(/data\/x\.json @\w+ \[file\/private-path\]/);
    expect(range.out).toMatch(/statement\.pdf @\w+ \[file\/document-file\]/);
    expectMasked(range.all);
    const tree = run(['--tree', 'HEAD', '--data', dataDir, '--exclude', 'data/**'], { cwd: repo });
    expect(tree.out).toMatch(/d\.ts:2 \[denylist\/payroll-number\]/);
    expect(tree.out).not.toMatch(/data\/x\.json/);
    writeFileSync(path.join(repo, 'new.md'), `Thanks, ${FRIEND}.\n`);
    const worktree = run(['--worktree', '--data', dataDir, '--exclude', 'data/**'], { cwd: repo });
    expect(worktree.out).toMatch(/new\.md:1 \[denylist\/person\]/);
    expect(worktree.out).toMatch(/d\.ts:2 \[denylist\/payroll-number\]/);
    const history = run(['--history', '--data', dataDir, '--json'], { cwd: repo });
    const json = JSON.parse(history.out) as { findings: { rule: string; lineKey?: string }[] };
    expect(json.findings.some((f) => f.rule === 'payroll-number' && f.lineKey?.length === 64)).toBe(true);
    expectMasked(history.all);
  });

  it('applies the allowlist by path in a range and a history scan', () => {
    const { repo, git } = newRepo('allow-repo');
    const base = git('rev-parse', 'HEAD').trim();
    writeFileSync(path.join(repo, '.leakguard-allow'), `CREDITS.md:${FRIEND}\n`);
    writeFileSync(path.join(repo, 'CREDITS.md'), `Thanks, ${FRIEND}.\n`);
    writeFileSync(path.join(repo, 'other.md'), `With thanks to ${FRIEND}.\n`);
    git('add', '.leakguard-allow', 'CREDITS.md', 'other.md');
    git('commit', '-q', '-m', 'docs: credits');
    for (const mode of [['--range', `${base}..HEAD`], ['--history']]) {
      const r = run([...mode, '--data', dataDir], { cwd: repo });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/other\.md @\w+:1 \[denylist\/person\]/);
      expect(r.out).not.toMatch(/CREDITS\.md|\.leakguard-allow/);
      expectMasked(r.all);
    }
  });

  it('takes GitHub’s own identities, but no one else’s', () => {
    const { repo, git } = newRepo('identity-repo');
    const base = git('rev-parse', 'HEAD').trim();
    const as = (name: string, email: string, msg: string) =>
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', msg], { cwd: repo, env: { ...env(), GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: 'GitHub', GIT_COMMITTER_EMAIL: 'noreply@github.com' } });
    as('dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com', 'build(deps): bump example');
    as('Dev', 'dev@example.com', 'Merge pull request #1 from example/branch');
    const clean = run(['--range', `${base}..HEAD`, '--data', dataDir], { cwd: repo });
    expect(clean.out).not.toMatch(/identity/);
    as('Someone', 'someone@example.org', 'chore: from someone else');
    const other = run(['--range', `${base}..HEAD`, '--data', dataDir], { cwd: repo });
    expect(other.code).toBe(1);
    expect(other.out.match(/\[identity\/author-email\]/g)).toHaveLength(1);
  });

  it('scans in a history only what can be published, not refs that stay on the machine', () => {
    const { repo, git } = newRepo('refs-repo');
    git('checkout', '-q', '-b', 'side');
    writeFileSync(path.join(repo, 'f.ts'), `export const w = '${PAYEE}';\n`);
    git('add', 'f.ts');
    git('commit', '-q', '-m', 'chore: f');
    const sha = git('rev-parse', 'HEAD').trim();
    git('checkout', '-q', 'main');
    git('branch', '-q', '-D', 'side');
    git('update-ref', 'refs/checkpoints/one', sha);
    expect(run(['--history', '--data', dataDir], { cwd: repo }).code).toBe(0);
    git('tag', 'v1', sha);
    const tagged = run(['--history', '--data', dataDir], { cwd: repo });
    expect(tagged.code).toBe(1);
    expect(tagged.out).toMatch(/f\.ts @\w+:1 \[denylist\//);
    expectMasked(tagged.all);
  });

  it('checks what a push would publish', () => {
    const { repo, git } = newRepo('push-repo');
    writeFileSync(path.join(repo, 'e.ts'), `export const z = '${PAYEE}';\n`);
    git('add', 'e.ts');
    git('commit', '-q', '-m', 'chore: e');
    const head = git('rev-parse', 'HEAD').trim();
    const r = run(['--pre-push', 'origin', '--data', dataDir], { cwd: repo, input: `refs/heads/main ${head} refs/heads/main ${'0'.repeat(40)}\n` });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/e\.ts @\w+:1 \[denylist\/payee\]/);
    expect(existsSync(path.join(repo, '.git'))).toBe(true);
  });

  describe('on a push, where the remote has some of the commits', () => {
    const OUTSIDER = 'someone@example.org';

    /** A hooked repository with `main` on a bare remote called origin, and a branch pushed there before main moved on. */
    function pushedRepo(name: string) {
      const { repo, git } = hookedRepo(name);
      const bare = (remote: string) => {
        const dir = path.join(tmp, `${name}-${remote}.git`);
        git('init', '-q', '--bare', '-b', 'main', dir);
        return dir;
      };
      const commit = (file: string, text: string, email?: string) => {
        writeFileSync(path.join(repo, file), text);
        git('add', file);
        git(...(email ? ['-c', `user.email=${email}`] : []), 'commit', '-q', '--no-verify', '-m', `chore: add ${file}`);
        return git('rev-parse', '--short=10', 'HEAD').trim();
      };
      const push = (...args: string[]) => {
        const r = spawnSync('git', ['push', '-q', ...args], { cwd: repo, env: env(), encoding: 'utf8' });
        const all = r.stdout + r.stderr;
        expectMasked(all);
        return { ok: r.status === 0, all };
      };
      const origin = bare('origin');
      git('remote', 'add', 'origin', origin);
      expect(push('origin', 'main').ok).toBe(true);
      git('checkout', '-q', '-b', 'work');
      commit('work.ts', 'export const a = 1;\n');
      expect(push('origin', 'work').ok).toBe(true);
      return { repo, git, bare, commit, push, origin };
    }

    /** The same, once someone else's commit was merged to origin's main and the branch rebased onto it. */
    function rebasedRepo(name: string) {
      const r = pushedRepo(name);
      r.git('checkout', '-q', 'main');
      const outside = r.commit('outside.ts', 'export const b = 1;\n', OUTSIDER);
      r.git('push', '-q', '--no-verify', 'origin', 'main');
      r.git('checkout', '-q', 'work');
      r.git('rebase', '-q', 'main');
      return { ...r, outside };
    }

    it('lets a branch be rebased over someone else’s commit already there', () => {
      const { push } = rebasedRepo('push-rebased');
      expect(push('--force', 'origin', 'work')).toMatchObject({ ok: true });
    });

    it('still blocks a new commit by someone else, or with personal data', () => {
      const { git, commit, push } = rebasedRepo('push-new');
      const theirs = commit('new.ts', 'export const c = 1;\n', 'other@example.org');
      const wrong = push('--force', 'origin', 'work');
      expect(wrong.ok).toBe(false);
      expect(wrong.all).toContain(`commit ${theirs} [identity/author-email]`);
      expect(wrong.all.match(/\[identity\/author-email\]/g)).toHaveLength(1);
      git('reset', '-q', '--hard', 'HEAD~1');
      commit('new.ts', `export const c = '${PAYEE}';\n`);
      // A pattern is found in a clone with no data too. A later commit that takes it out does not hide it.
      commit('mail.ts', `// ${['olly', 'mail.co.uk'].join('@')}\n`);
      commit('mail.ts', 'export {};\n');
      const leak = push('--force', 'origin', 'work');
      expect(leak.ok).toBe(false);
      expect(leak.all).toMatch(/new\.ts @\w+:1 \[denylist\/payee\]/);
      expect(leak.all).toMatch(/mail\.ts @\w+:1 \[pattern\/email\]/);
      expect(leak.all).not.toMatch(/outside\.ts|identity/);
    });

    it('still checks a commit amended since it was pushed', () => {
      const { repo, git, push } = pushedRepo('push-amended');
      writeFileSync(path.join(repo, 'work.ts'), `export const a = '${PAYEE}';\n`);
      git('add', 'work.ts');
      git('commit', '-q', '--no-verify', '--amend', '--no-edit');
      const r = push('--force', 'origin', 'work');
      expect(r.ok).toBe(false);
      expect(r.all).toMatch(/work\.ts @\w+:1 \[denylist\/payee\]/);
    });

    it('checks a commit one remote has before it goes to another', () => {
      const { git, bare, push, outside } = rebasedRepo('push-second');
      expect(push('--force', 'origin', 'work').ok).toBe(true);
      const finding = `commit ${outside} [identity/author-email]`;
      git('remote', 'add', 'backup', bare('backup'));
      // A branch new to it, then one it has an older version of.
      expect(push('backup', 'work')).toMatchObject({ ok: false, all: expect.stringContaining(finding) as string });
      expect(push('backup', 'work~2:refs/heads/work').ok).toBe(true);
      expect(push('backup', 'work')).toMatchObject({ ok: false, all: expect.stringContaining(finding) as string });
      // By its address, no remote's refs count.
      expect(push(bare('address'), 'work')).toMatchObject({ ok: false, all: expect.stringContaining(finding) as string });
      // Once it has the commit, a new branch on top of it goes.
      git('push', '-q', '--no-verify', 'backup', 'main');
      expect(push('backup', 'work:refs/heads/again').ok).toBe(true);
    });

    it('does not take a remote’s refs for a place it only pushes to', () => {
      const { git, bare, push, origin, outside } = rebasedRepo('push-url');
      const finding = `commit ${outside} [identity/author-email]`;
      git('remote', 'set-url', '--push', 'origin', bare('fork'));
      expect(push('origin', 'work')).toMatchObject({ ok: false, all: expect.stringContaining(finding) as string });
      git('remote', 'set-url', '--push', 'origin', origin);
      expect(push('--force', 'origin', 'work').ok).toBe(true);
    });

    it('takes no refs for a remote whose name is a pattern', () => {
      const { repo, git } = pushedRepo('push-glob');
      for (const name of ['o*', 'origi?', '[o]rigin']) {
        git('config', `remote.${name}.url`, path.join(tmp, 'glob.git'));
        expect(git('remote').split('\n')).toContain(name);
        expect(trackedOn(repo, name)).toEqual([]);
      }
    });

    it('knows which refs a remote answers for', () => {
      const { repo, git, origin } = pushedRepo('push-refs');
      expect(trackedOn(repo, 'origin')).toEqual(['--remotes=origin']);
      for (const other of [undefined, 'orig', '*', origin]) expect(trackedOn(repo, other)).toEqual([]);
      // Older versions of git let one remote's name sit under another's.
      git('config', 'remote.origin/two.url', path.join(tmp, 'two.git'));
      expect(trackedOn(repo, 'origin')).toEqual(['--exclude=origin/two/*', '--remotes=origin']);
      git('config', '--remove-section', 'remote.origin/two');
      const ssh = ['git', 'github.com'].join('@');
      git('remote', 'set-url', 'origin', 'https://github.com/example/app');
      git('remote', 'set-url', '--push', 'origin', `${ssh}:example/app.git`);
      expect(trackedOn(repo, 'origin')).toEqual(['--remotes=origin']);
      git('remote', 'set-url', '--push', 'origin', `${ssh}:someone/app.git`);
      expect(trackedOn(repo, 'origin')).toEqual([]);
    });
  });
});
