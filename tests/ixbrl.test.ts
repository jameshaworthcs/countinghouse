// A micro-entity's accounts as an iXBRL file (docs/FORMULAS.md §22, "The iXBRL file"; shared/ixbrl.ts):
// the file itself against a golden copy, its structure (well formed, every context and unit there and
// used, every fact Companies House's specification asks for), negative figures, the period before,
// markup in names, the taxonomy by the period's end; and what stops one being made, from the books and
// through the app. Every name and figure is invented.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balanceSheetStatements, ROUNDING_STATEMENT } from '../src/shared/accounts-filing';
import type { IxbrlReadiness } from '../src/shared/api';
import { addDays, today } from '../src/shared/dates';
import { escapeXml, FRC_TAXONOMIES, isCompanyNumber, ixbrlProblems, renderIxbrl, sheetProblems, TAGS, taxonomyFor, type IxbrlAccounts, type IxbrlFigure, type IxbrlSheet } from '../src/shared/ixbrl';
import { createApp, type App } from '../src/server/app';
import { tradingOf } from '../src/server/analytics/accounts-filing';
import { loadConfig } from '../src/server/config';
import { balanceId, transactionId } from '../src/server/ids';
import type { Account, Company, Transaction } from '../src/shared/schema';
import { findAll, parseXml, textOf, type XmlElement } from './xml';

/** A balance sheet from the lines entered, its totals worked out. */
function sheet(now: Record<'A' | 'B' | 'C' | 'D' | 'E' | 'H' | 'I' | 'J', number>, before?: typeof now): { sheet: IxbrlSheet; equity: IxbrlFigure } {
  const whole = (v: typeof now) => {
    const F = v.C + v.D - v.E;
    const G = v.A + v.B + F;
    return { ...v, F, G, K: G - v.H - v.I - v.J };
  };
  const [n, p] = [whole(now), before ? whole(before) : undefined];
  const s = Object.fromEntries((Object.keys(n) as (keyof IxbrlSheet)[]).map((l) => [l, { value: n[l], ...(p ? { prior: p[l] } : {}) }])) as IxbrlSheet;
  return { sheet: s, equity: s.K };
}

const PERIOD = { start: '2025-01-01', end: '2025-12-31' };
const ACCOUNTS: IxbrlAccounts = {
  company: { name: 'Example Studio Ltd', number: '12345678' },
  period: PERIOD,
  prior: { start: '2024-01-01', end: '2024-12-31' },
  particulars: { type: 'a private company limited by shares', registeredIn: 'England and Wales', registeredOffice: '1 Example Street, Exampleton', legalForm: 'private-limited-by-shares', principalActivities: 'Pottery classes & studio hire' },
  // Net current liabilities this year: a figure below nothing in two lines.
  ...sheet({ A: 0, B: 4_250, C: 3_120, D: 480, E: 9_875, H: 1_500, I: 0, J: 900 }, { A: 100, B: 5_600, C: 12_345, D: 0, E: 6_010, H: 0, I: 0, J: 750 }),
  employees: { average: 1.5, prior: 1 },
  dormant: false,
  trading: 'trading',
  statements: balanceSheetStatements(PERIOD),
  approval: { date: '2026-03-14', director: 'Jo Example' },
  notes: {
    rounding: ROUNDING_STATEMENT,
    advances: { opening: 0, advanced: 1_500, repaid: 400, closing: 1_100, terms: 'Interest: 2.25% a year. Main conditions: unsecured, repayable on demand.' },
    directors: 'There were no other advances, credits or guarantees for directors.',
    commitments: { text: 'A lease of equipment.', amount: 3_600, priorText: 'A lease of equipment.', priorAmount: 4_800 },
    offBalanceSheet: 'There were no arrangements not included in the balance sheet.',
  },
  software: 'Counting House',
};

const facts = (root: XmlElement, name: string) => [...findAll(root, 'ix:nonNumeric'), ...findAll(root, 'ix:nonFraction')].filter((f) => f.attributes.name === name);
const fact = (root: XmlElement, name: string, contextRef: string) => facts(root, name).find((f) => f.attributes.contextRef === contextRef);
/** A number a fact reports, as an XBRL reader takes it: its digits, its scale and its sign. */
const valueOf = (f: XmlElement) => (f.attributes.sign === '-' ? -1 : 1) * Number(textOf(f).replace(/,/g, '')) * 10 ** Number(f.attributes.scale);

describe('the file', () => {
  const xml = renderIxbrl(ACCOUNTS);
  const root = parseXml(xml);

  it('is the golden copy, byte for byte', async () => {
    await expect(xml).toMatchFileSnapshot('./fixtures/ixbrl/micro-entity.xhtml');
    await expect(renderIxbrl({ ...ACCOUNTS, prior: { ...ACCOUNTS.prior!, restated: true }, notes: { ...ACCOUNTS.notes, priorPeriod: 'Prior period adjustment. A sale was counted twice.' }, profitAndLoss: { A: { value: 20_000, prior: 25_000 }, B: { value: 12, prior: 0 }, C: { value: 0, prior: 0 }, D: { value: -12_570, prior: -12_570 }, E: { value: -1_350, prior: -1_350 }, F: { value: -9_802, prior: -4_100 }, G: { value: 0, prior: -1_326 }, H: { value: -3_710, prior: 5_654 } } })).toMatchFileSnapshot('./fixtures/ixbrl/micro-entity-with-profit-and-loss.xhtml');
  });

  it('begins with the declaration Companies House asks for, and is well-formed XHTML with the iXBRL 1.1 namespaces', () => {
    expect(xml.split('\n')[0]).toBe('<?xml version="1.0"?>');
    expect(root.name).toBe('html');
    expect(root.attributes).toMatchObject({ xmlns: 'http://www.w3.org/1999/xhtml', 'xmlns:ix': 'http://www.xbrl.org/2013/inlineXBRL', 'xmlns:xbrli': 'http://www.xbrl.org/2003/instance', 'xmlns:core': 'http://xbrl.frc.org.uk/fr/2025-01-01/core', 'xmlns:bus': 'http://xbrl.frc.org.uk/cd/2025-01-01/business', 'xmlns:direp': 'http://xbrl.frc.org.uk/reports/2025-01-01/direp' });
    // Every prefix used is declared.
    const prefixes = new Set([...xml.matchAll(/<\/?([a-z0-9]+):/g)].map((m) => m[1]!));
    for (const p of prefixes) expect(root.attributes).toHaveProperty(`xmlns:${p}`);
    expect(findAll(root, 'ix:header')).toHaveLength(1);
    for (const part of ['ix:hidden', 'ix:references', 'ix:resources']) expect(findAll(findAll(root, 'ix:header')[0]!, part)).toHaveLength(1);
    // No script, and nothing fetched: only the taxonomy is named.
    expect(findAll(root, 'script')).toHaveLength(0);
    expect([...xml.matchAll(/(?:src|href)="([^"]*)"/g)].map((m) => m[1])).toEqual(['https://xbrl.frc.org.uk/FRS-102/2025-01-01/FRS-102-2025-01-01.xsd']);
  });

  it('defines every context and unit a fact names, once, and none that no fact uses', () => {
    const defined = findAll(root, 'xbrli:context').map((c) => c.attributes.id!);
    const used = [...findAll(root, 'ix:nonNumeric'), ...findAll(root, 'ix:nonFraction')].map((f) => f.attributes.contextRef!);
    expect(new Set(defined).size).toBe(defined.length);
    expect([...new Set(used)].sort()).toEqual([...defined].sort());
    expect(findAll(root, 'xbrli:unit').map((u) => [u.attributes.id, textOf(u)])).toEqual([['GBP', 'iso4217:GBP'], ['pure', 'xbrli:pure']]);
    for (const f of findAll(root, 'ix:nonFraction')) expect(['GBP', 'pure']).toContain(f.attributes.unitRef);
    for (const c of findAll(root, 'xbrli:context')) expect(textOf(findAll(c, 'xbrli:identifier')[0]!)).toBe('12345678');
    const periodOf = (id: string) => textOf(findAll(findAll(root, 'xbrli:context').find((c) => c.attributes.id === id)!, 'xbrli:period')[0]!);
    expect(periodOf('current-period')).toBe('2025-01-012025-12-31');
    expect(periodOf('current-instant')).toBe('2025-12-31');
    expect(periodOf('prior-instant')).toBe('2024-12-31');
    expect(periodOf('prior-period')).toBe('2024-01-012024-12-31');
  });

  it('gives every fact Companies House’s specification makes mandatory, for the current period', () => {
    expect(textOf(fact(root, 'bus:UKCompaniesHouseRegisteredNumber', 'current-period')!)).toBe('12345678');
    expect(textOf(fact(root, 'bus:EntityCurrentLegalOrRegisteredName', 'current-period')!)).toBe('Example Studio Ltd');
    expect(textOf(fact(root, 'bus:BalanceSheetDate', 'current-instant')!)).toBe('31 December 2025');
    expect(textOf(fact(root, 'bus:StartDateForPeriodCoveredByReport', 'current-instant')!)).toBe('1 January 2025');
    expect(textOf(fact(root, 'bus:EndDateForPeriodCoveredByReport', 'current-instant')!)).toBe('31 December 2025');
    expect(textOf(fact(root, 'core:DateAuthorisationFinancialStatementsForIssue', 'current-instant')!)).toBe('14 March 2026');
    expect(textOf(fact(root, 'bus:EntityDormantTruefalse', 'current-period')!)).toBe('false');
    // Trading is the taxonomy's default, so its dimension is not given.
    expect(facts(root, 'bus:EntityTradingStatus').map((f) => f.attributes.contextRef)).toEqual(['current-period']);
    const memberOf = (name: string) => textOf(findAll(findAll(root, 'xbrli:context').find((c) => c.attributes.id === facts(root, name)[0]!.attributes.contextRef)!, 'xbrldi:explicitMember')[0]!);
    expect(memberOf('bus:AccountingStandardsApplied')).toBe('bus:Micro-entities');
    expect(memberOf('bus:AccountsStatusAuditedOrUnaudited')).toBe('bus:AuditExempt-NoAccountantsReport');
    expect(memberOf('bus:AccountsType')).toBe('bus:FullAccounts');
    // The director who signs, and their name, are the same officer.
    expect(memberOf('core:DirectorSigningFinancialStatements')).toBe('bus:Director1');
    expect(memberOf('bus:NameEntityOfficer')).toBe('bus:Director1');
    expect(textOf(facts(root, 'bus:NameEntityOfficer')[0]!)).toBe('Jo Example');
    expect(valueOf(fact(root, 'core:AverageNumberEmployeesDuringPeriod', 'current-period')!)).toBe(1.5);
    expect(fact(root, 'core:AverageNumberEmployeesDuringPeriod', 'current-period')!.attributes).toMatchObject({ unitRef: 'pure', decimals: '1' });
    for (const f of findAll(root, 'ix:nonNumeric').filter((x) => /Date/.test(x.attributes.name!))) expect(f.attributes.format).toBe('ixt:datelonguk');
  });

  it('gives what HMRC’s joint filing check 3312 asks for besides: the legal form, by its member, and the principal activities', () => {
    const formOf = (x: XmlElement) => {
      const f = facts(x, 'bus:LegalFormEntity');
      expect(f).toHaveLength(1);
      const member = findAll(findAll(x, 'xbrli:context').find((c) => c.attributes.id === f[0]!.attributes.contextRef)!, 'xbrldi:explicitMember')[0]!;
      return [member.attributes.dimension, textOf(member)];
    };
    expect(formOf(root)).toEqual(['bus:LegalFormEntityDimension', 'bus:PrivateLimitedCompanyLtd']);
    expect(formOf(parseXml(renderIxbrl({ ...ACCOUNTS, particulars: { ...ACCOUNTS.particulars, legalForm: 'private-limited-by-guarantee' } })))).toEqual(['bus:LegalFormEntityDimension', 'bus:CompanyLimitedByGuarantee']);
    expect(textOf(fact(root, 'bus:DescriptionPrincipalActivities', 'current-period')!)).toBe('Pottery classes & studio hire');
  });

  it('carries the four statutory statements in Companies House’s words, with the phrases it checks for', () => {
    const statement = (name: string) => textOf(facts(root, `direp:${name}`)[0]!);
    expect(statement('StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies')).toMatch(/exemption .*section 477 of the Companies Act 2006/);
    expect(statement('StatementThatMembersHaveNotRequiredCompanyToObtainAnAudit')).toContain('members have not required the company to obtain an audit');
    expect(statement('StatementThatDirectorsAcknowledgeTheirResponsibilitiesUnderCompaniesAct')).toMatch(/directors acknowledge their responsibilities.*the Act/);
    const micro = statement('StatementThatAccountsHaveBeenPreparedInAccordanceWithProvisionsSmallCompaniesRegime');
    for (const phrase of ['prepared', 'in accordance with', 'provisions', 'micro', 'small companies']) expect(micro).toContain(phrase);
  });

  it('tags every line of the balance sheet, this year and last, in whole pounds, with a minus only in the tag', () => {
    const lines: [keyof IxbrlSheet, string, string][] = [
      ['A', 'core:CalledUpShareCapitalNotPaidNotExpressedAsCurrentAsset', ''],
      ['B', 'core:FixedAssets', ''],
      ['C', 'core:CurrentAssets', ''],
      ['D', 'core:PrepaymentsAccruedIncomeNotExpressedWithinCurrentAssetSubtotal', ''],
      ['E', 'core:Creditors', '-within-one-year'],
      ['F', 'core:NetCurrentAssetsLiabilities', ''],
      ['G', 'core:TotalAssetsLessCurrentLiabilities', ''],
      ['H', 'core:Creditors', '-after-one-year'],
      ['I', 'core:ProvisionsForLiabilitiesBalanceSheetSubtotal', ''],
      ['J', 'core:AccruedLiabilitiesNotExpressedWithinCreditorsSubtotal', ''],
      ['K', 'core:NetAssetsLiabilities', ''],
      ['K', 'core:Equity', ''],
    ];
    for (const [line, name, member] of lines) {
      expect(valueOf(fact(root, name, `current-instant${member}`)!), `${line} now`).toBe(ACCOUNTS.sheet[line].value);
      expect(valueOf(fact(root, name, `prior-instant${member}`)!), `${line} before`).toBe(ACCOUNTS.sheet[line].prior);
    }
    const f = fact(root, 'core:NetCurrentAssetsLiabilities', 'current-instant')!;
    expect(f.attributes).toEqual({ name: 'core:NetCurrentAssetsLiabilities', contextRef: 'current-instant', unitRef: 'GBP', decimals: '0', scale: '0', format: 'ixt:numcommadot', sign: '-' });
    expect(textOf(f)).toBe('6,275');
    expect(xml).toContain('>(<ix:nonFraction name="core:NetCurrentAssetsLiabilities"');
    // A figure is never written with its own minus sign, and one above nothing has no sign.
    for (const x of findAll(root, 'ix:nonFraction')) {
      expect(textOf(x)).toMatch(/^\d{1,3}(,\d{3})*(\.\d+)?$/);
      if (x.attributes.sign) expect(valueOf(x)).toBeLessThan(0);
    }
  });

  it('tags the notes: advances to directors at the start and end, commitments both years', () => {
    expect(valueOf(fact(root, 'direp:AdvancesCreditsDirectors', 'prior-instant')!)).toBe(0);
    expect(valueOf(fact(root, 'direp:AdvancesCreditsMadeInPeriodDirectors', 'current-period')!)).toBe(1_500);
    expect(valueOf(fact(root, 'direp:AdvancesCreditsRepaidInPeriodDirectors', 'current-period')!)).toBe(400);
    expect(valueOf(fact(root, 'direp:AdvancesCreditsDirectors', 'current-instant')!)).toBe(1_100);
    expect(valueOf(fact(root, 'core:FinancialCommitmentsOtherThanCapitalCommitments', 'prior-instant')!)).toBe(4_800);
    expect(textOf(root)).toContain('Its registered office is 1 Example Street, Exampleton.');
    expect(textOf(root)).toContain(ROUNDING_STATEMENT);
  });

  it('gives a first period no comparatives, no context for one and no opening advance to tag', () => {
    const { prior: _p, ...first } = ACCOUNTS;
    const one = parseXml(renderIxbrl({ ...first, ...sheet({ A: 0, B: 0, C: 500, D: 0, E: 200, H: 0, I: 0, J: 0 }), employees: { average: 1 } }));
    expect(findAll(one, 'xbrli:context').some((c) => c.attributes.id!.startsWith('prior'))).toBe(false);
    expect(facts(one, 'core:NetAssetsLiabilities')).toHaveLength(1);
    expect(facts(one, 'direp:AdvancesCreditsDirectors')).toHaveLength(1);
  });

  it('says a restated year is, and tags the note on why', () => {
    const r = parseXml(renderIxbrl({ ...ACCOUNTS, prior: { ...ACCOUNTS.prior!, restated: true }, notes: { ...ACCOUNTS.notes, priorPeriod: 'A sale was counted twice.' } }));
    expect(findAll(r, 'th').map(textOf)).toContain('31 December 2024Restated');
    expect(textOf(facts(r, 'core:GeneralDescriptionPriorPeriodPolicyChangeAdjustmentsTheirEffect')[0]!)).toBe('A sale was counted twice.');
    expect(findAll(root, 'th').map(textOf)).not.toContain('31 December 2024Restated');
  });

  it('tags a cost as what it cost, and a tax credit the other way', () => {
    const line = (value: number) => ({ value });
    const { prior: _p, ...first } = ACCOUNTS;
    const r = parseXml(renderIxbrl({ ...first, ...sheet({ A: 0, B: 0, C: 500, D: 0, E: 200, H: 0, I: 0, J: 0 }), employees: { average: 1 }, profitAndLoss: { A: line(900), B: line(0), C: line(0), D: line(-700), E: line(0), F: line(-400), G: line(38), H: line(-162) } }));
    expect(valueOf(facts(r, 'core:StaffCostsEmployeeBenefitsExpense')[0]!)).toBe(700);
    expect(valueOf(facts(r, 'core:TaxTaxCreditOnProfitOrLossOnOrdinaryActivities')[0]!)).toBe(-38);
    expect(valueOf(facts(r, 'core:ProfitLoss')[0]!)).toBe(-162);
    // Nothing turned round is nothing, not minus nothing.
    expect(facts(r, 'core:RawMaterialsConsumablesUsed')[0]!.attributes.sign).toBeUndefined();
    expect(facts(root, 'core:ProfitLoss')).toHaveLength(0);
  });

  it('marks a dormant company so, with its own audit exemption, and one that never traded', () => {
    const r = parseXml(renderIxbrl({ ...ACCOUNTS, dormant: true, trading: 'never-traded', statements: balanceSheetStatements(PERIOD, { dormant: true }) }));
    expect(textOf(facts(r, 'bus:EntityDormantTruefalse')[0]!)).toBe('true');
    expect(facts(r, 'bus:EntityTradingStatus')[0]!.attributes.contextRef).toBe('current-period-never-traded');
    expect(textOf(facts(r, 'direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection480CompaniesAct2006RelatingToDormantCompanies')[0]!)).toMatch(/exemption .*section 480 of the Companies Act 2006/);
    expect(facts(r, 'direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies')).toHaveLength(0);
  });
});

describe('names with markup in them', () => {
  it('are escaped wherever they go, and read back as they were', () => {
    const name = `Ember & <b>"Ash"</b> O'Neil Ltd`;
    const xml = renderIxbrl({ ...ACCOUNTS, company: { ...ACCOUNTS.company, name }, approval: { ...ACCOUNTS.approval, director: `</p><script>alert('x')</script>` }, notes: { ...ACCOUNTS.notes, offBalanceSheet: 'A & B < C', commitments: { text: ']]> & more' } } });
    const root = parseXml(xml);
    expect(xml).not.toMatch(/<script|<b>/);
    expect(textOf(facts(root, 'bus:EntityCurrentLegalOrRegisteredName')[0]!)).toBe(name);
    expect(textOf(facts(root, 'bus:NameEntityOfficer')[0]!)).toBe(`</p><script>alert('x')</script>`);
    expect(textOf(root)).toContain('A & B < C');
    expect(findAll(root, 'title').map(textOf)[0]).toContain(name);
  });

  it('as a property: any text gives a well-formed file, with only the characters XML does not allow left out', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 60 }), (s) => {
        const words = `x${s}`;
        const root = parseXml(renderIxbrl({ ...ACCOUNTS, company: { ...ACCOUNTS.company, name: words }, approval: { ...ACCOUNTS.approval, director: words } }));
        // eslint-disable-next-line no-control-regex
        const allowed = [...words].filter((ch) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(ch)).join('');
        expect(textOf(facts(root, 'bus:EntityCurrentLegalOrRegisteredName')[0]!)).toBe(allowed);
      }),
      { numRuns: 60 },
    );
    expect(escapeXml('a\u0000b\u001fc')).toBe('abc');
  });
});

describe('figures, as a property', () => {
  it('any balance sheet that adds up is tagged with exactly its figures', () => {
    const n = fc.integer({ min: -2_000_000, max: 2_000_000 });
    const lines = fc.record({ A: n, B: n, C: n, D: n, E: n, H: n, I: n, J: n });
    fc.assert(
      fc.property(lines, lines, (now, before) => {
        const s = sheet(now, before);
        const root = parseXml(renderIxbrl({ ...ACCOUNTS, ...s }));
        for (const [name, line] of [['core:FixedAssets', 'B'], ['core:NetCurrentAssetsLiabilities', 'F'], ['core:NetAssetsLiabilities', 'K']] as const) {
          expect(valueOf(fact(root, name, 'current-instant')!) || 0).toBe(s.sheet[line].value || 0);
          expect(valueOf(fact(root, name, 'prior-instant')!) || 0).toBe(s.sheet[line].prior! || 0);
        }
      }),
      { numRuns: 60 },
    );
  });
});

describe('the taxonomy', () => {
  it('goes by the period’s last day: each year’s suite, one row each', () => {
    expect(FRC_TAXONOMIES.map((x) => x.suite)).toEqual(['FRC 2023', 'FRC 2024', 'FRC 2025', 'FRC 2026']);
    expect(taxonomyFor('2024-12-31').schemaRef).toBe('https://xbrl.frc.org.uk/FRS-102/2024-01-01/FRS-102-2024-01-01.xsd');
    expect(taxonomyFor('2025-01-01').suite).toBe('FRC 2025');
    expect(taxonomyFor('2026-06-30')).toMatchObject({ suite: 'FRC 2026', core: 'http://xbrl.frc.org.uk/fr/2026-01-01/core' });
    expect(taxonomyFor('2027-03-31').suite).toBe('FRC 2026');
    expect(taxonomyFor('2021-12-31').suite).toBe('FRC 2023');
  });

  it('uses no tag that is not in its list of them, which a new suite is checked against', () => {
    const xml = [ACCOUNTS, { ...ACCOUNTS, dormant: true, trading: 'no-longer-trading' as const }].map((a) => renderIxbrl({ ...a, notes: { ...a.notes, priorPeriod: 'x' }, profitAndLoss: Object.fromEntries('ABCDEFGH'.split('').map((l) => [l, { value: 1, prior: 1 }])) as unknown as NonNullable<IxbrlAccounts['profitAndLoss']> })).join('');
    const used = new Set([...xml.matchAll(/(?:name|dimension)="(core|bus|direp):([^"]+)"|>(core|bus|direp):([^<]+)</g)].map((m) => `${m[1] ?? m[3]}:${m[2] ?? m[4]}`));
    const listed = new Set(Object.entries(TAGS).flatMap(([p, names]) => names.map((n) => `${p}:${n}`)));
    for (const tag of used) expect(listed).toContain(tag);
  });
});

describe('what stops a file being made', () => {
  const without = (change: Partial<IxbrlAccounts>) => ixbrlProblems({ ...ACCOUNTS, ...change });
  it('says each thing missing, and makes none', () => {
    expect(ixbrlProblems(ACCOUNTS)).toEqual([]);
    expect(without({ company: { name: 'Example Studio Ltd', number: '' } })[0]).toMatch(/number is not a Companies House number/);
    expect(without({ approval: { date: '', director: 'Jo Example' } })[0]).toMatch(/date of approval/);
    expect(without({ approval: { date: '2025-12-30', director: 'Jo Example' } })[0]).toMatch(/before the balance sheet date/);
    expect(without({ approval: { date: '2026-03-14', director: ' ' } })[0]).toMatch(/No director is named/);
    expect(without({ employees: { average: NaN } })[0]).toMatch(/average number of employees/);
    expect(without({ statements: ACCOUNTS.statements.slice(1) })[0]).toMatch(/audit-exemption/);
    expect(() => renderIxbrl({ ...ACCOUNTS, approval: { date: '', director: '' } })).toThrow(/date of approval.*No director/);
  });
  it('refuses a period before that is not known, which is never given as nothing', () => {
    const noPrior = Object.fromEntries(Object.entries(ACCOUNTS.sheet).map(([l, f]) => [l, { value: f.value }])) as unknown as IxbrlSheet;
    expect(without({ sheet: noPrior, equity: { value: ACCOUNTS.equity.value } })[0]).toMatch(/period before is not known/);
    expect(without({ sheet: { ...ACCOUNTS.sheet, H: { value: 1_500 } } })[0]).toMatch(/period before is not known/);
    // A first period has none to give.
    expect(ixbrlProblems({ ...ACCOUNTS, prior: undefined, sheet: noPrior, equity: { value: ACCOUNTS.equity.value } })).toEqual([]);
  });
  it('refuses the one HMRC takes without the period before’s profit and loss account, or what the company did', () => {
    const pl = (prior?: number) => Object.fromEntries('ABCDEFGH'.split('').map((l) => [l, { value: 0, ...(prior === undefined ? {} : { prior }) }])) as unknown as NonNullable<IxbrlAccounts['profitAndLoss']>;
    expect(without({ profitAndLoss: pl(0) })).toEqual([]);
    expect(without({ profitAndLoss: pl() })[0]).toMatch(/profit and loss account of the period before \(to 31 December 2024\)/);
    const particulars = { ...ACCOUNTS.particulars, principalActivities: ' ' };
    expect(without({ profitAndLoss: pl(0), particulars })[0]).toMatch(/what the company did.*3312/);
    // Companies House does not ask for it.
    expect(without({ particulars })).toEqual([]);
  });
  it('refuses a balance sheet that does not add up, or is not its capital and reserves', () => {
    const off = { ...ACCOUNTS.sheet, F: { value: -6_274, prior: 6_335 } };
    expect(sheetProblems(off, ACCOUNTS.equity)[0]).toMatch(/Net current assets/);
    expect(sheetProblems(ACCOUNTS.sheet, { value: 1 })).toEqual([expect.stringMatching(/does not balance/)]);
    expect(sheetProblems(ACCOUNTS.sheet, ACCOUNTS.equity, 'prior')).toEqual([]);
    expect(() => renderIxbrl({ ...ACCOUNTS, equity: { value: 1 } })).toThrow(/does not balance/);
  });
  it('knows a company number', () => {
    for (const ok of ['12345678', '01234567', 'SC123456', 'NI012345', 'OC301234']) expect(isCompanyNumber(ok)).toBe(true);
    for (const bad of [undefined, '', '1234567', '123456789', 'ABCDEFGH']) expect(isCompanyNumber(bad)).toBe(false);
  });
});

describe('whether a company was dormant, and whether it has traded', () => {
  const p = { start: '2025-01-01', end: '2025-12-31' };
  const posting = (ledger: string, date: string, id: string) => ({ id: `${id}:${ledger}`, date, ledger, amount: 1, source: { kind: 'row' as const, id }, memo: '' });
  const of = (postings: ReturnType<typeof posting>[], books = {}) => tradingOf({ postings }, { incorporatedOn: '2024-01-01', ...books }, p);
  it('is dormant with nothing in the period but fees to Companies House, whoever paid them (CA 2006 s1169(3))', () => {
    expect(of([])).toEqual({ dormant: true, status: 'never-traded' });
    expect(of([posting('directors-loan', '2025-02-01', 'a'), posting('companies-house-fees', '2025-02-01', 'a')]).dormant).toBe(true);
    // The subscribers' shares leave it dormant in the period it was incorporated in, and only then.
    const shares = [posting('share-capital-unpaid', '2025-01-01', 'b'), posting('share-capital', '2025-01-01', 'b')];
    expect(of(shares, { incorporatedOn: '2025-01-01' }).dormant).toBe(true);
    expect(of(shares).dormant).toBe(false);
  });
  it('is not dormant with anything else, a loan or a bank charge among them', () => {
    expect(of([posting('directors-loan', '2025-02-01', 'a'), posting('bank:studio', '2025-02-01', 'a')]).dormant).toBe(false);
    expect(of([posting('bank-charges', '2025-02-01', 'a'), posting('bank:studio', '2025-02-01', 'a')]).dormant).toBe(false);
    // What came before or after the period is not in it.
    expect(of([posting('bank-charges', '2024-12-31', 'a'), posting('bank-charges', '2026-01-01', 'b')]).dormant).toBe(true);
  });
  it('has traded once it started to, or has a sale', () => {
    expect(of([], { tradeStartedOn: '2025-06-01' }).status).toBe('trading');
    expect(of([], { tradeStartedOn: '2026-06-01' }).status).toBe('never-traded');
    expect(of([posting('turnover', '2024-06-01', 'a')]).status).toBe('trading');
    expect(of([posting('interest-receivable', '2025-06-01', 'a')]).status).toBe('never-traded');
  });
});

// ─── Through the app ─────────────────────────────────────────────────────────────────────────────────

describe('through the app', () => {
  const stamp = '2024-01-01T00:00:00+00:00';
  const CO = 'example-studio';
  const JSON_HEADERS = { host: 'localhost', 'x-finance-csrf': '1', 'content-type': 'application/json' };
  let app: App;
  let dir: string;
  const base = `/api/company-books/${CO}/accounts/2025-12-31`;
  const get = (url: string) => app.app.request(`http://localhost${url}`, { headers: { host: 'localhost' } });
  const send = (method: string, url: string, body: unknown, headers: Record<string, string> = JSON_HEADERS) => app.app.request(`http://localhost${url}`, { method, headers, body: JSON.stringify(body) });
  const readiness = async () => (await (await get(`${base}/ixbrl/readiness`)).json()) as IxbrlReadiness;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'finance-ixbrl-'));
    const config = loadConfig({ FINANCE_DATA_DIR: path.join(dir, 'data'), FINANCE_WORK_DIR: path.join(dir, 'work'), FINANCE_WATCH: '0' });
    config.webDist = path.join(dir, 'no-web');
    app = await createApp(config, { version: 'test', env: {}, inbox: false, pauseJobs: true });
    const { store } = app.ctx;
    const acct = (id: string, name: string, type: Account['type'], extra: Partial<Account> = {}): Account => ({ id, name, type, currency: 'GBP', status: 'open', aliases: [], includeInNetWorth: true, createdAt: stamp, updatedAt: stamp, ...extra });
    const company = (id: string, name: string, extra: Partial<Company> = {}): Company => ({ id, name, holdings: [], valuations: [], createdBy: 'owner', createdAt: stamp, updatedAt: stamp, books: { incorporatedOn: '2024-01-01', accountingReferenceDate: '12-31', periods: [], ctPeriods: [], tradeStartedOn: '2024-02-01', filings: [], setBy: 'owner', updatedAt: stamp }, ...extra });
    await store.setCompanies([company(CO, 'Example Studio & Sons Ltd')]);
    await store.setAccounts([acct('studio-bank', 'Studio Account', 'current', { companyId: CO, includeInNetWorth: false })]);
    const row = (date: string, amount: number, description: string, ledger: string): Transaction => ({ id: transactionId('studio-bank', date, amount, description, 0), accountId: 'studio-bank', date, amount, currency: 'GBP', description, source: {}, createdAt: stamp, books: { ledger, setBy: 'user' } });
    await store.addTransactions([row('2024-03-01', 5_000.4, 'EXAMPLE CLIENT LTD', 'turnover'), row('2025-02-01', 6_000, 'EXAMPLE CLIENT LTD', 'turnover'), row('2025-09-01', -200.75, 'EXAMPLE HOSTING LTD', 'software-hosting')], 'test');
    await store.addBalances([['2024-12-31', 5_000.4] as const, ['2025-12-31', 10_799.65] as const].map(([date, balance]) => ({ id: balanceId('studio-bank', date, balance, 'statement'), accountId: 'studio-bank', date, balance, currency: 'GBP', kind: 'statement' as const, dateSource: 'document' as const, source: {}, createdAt: stamp })), 'test');
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses while anything is missing, naming each: the number, the approval, the notes, the employees, eligibility', async () => {
    const r = await readiness();
    expect(r.ready).toBe(false);
    expect(r.blockers.map((b) => b.key).sort()).toEqual(['approval-date', 'eligibility', 'employees', 'notes', 'number', 'particulars', 'registered-office', 'signing-director']);
    expect(r).toMatchObject({ taxonomy: { suite: 'FRC 2025' }, trading: { dormant: false, status: 'trading' } });
    const res = await get(`${base}/ixbrl`);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; blockers: { key: string }[] };
    expect(body.error).toMatch(/cannot be made yet/);
    expect(body.blockers.map((b) => b.key)).toContain('signing-director');
  });

  it('makes the file before the accounts are recorded as filed, once the owner has approved them', async () => {
    await app.ctx.store.updateCompany(CO, (c) => ({ ...c!, number: '12345678' }), 'test: number');
    expect((await send('PUT', `/api/companies/${CO}/accounts-notes`, { periodEnd: '2025-12-31', employees: 1, notes: { offBalanceSheet: { none: true }, commitments: { none: true }, directors: { none: true }, notExcluded: true, particulars: { registeredIn: 'england-and-wales', type: 'private-limited-by-shares', notWoundUp: true } } })).status).toBe(200);
    expect((await readiness()).blockers.map((b) => b.key)).toEqual(['approval-date', 'signing-director', 'registered-office']);
    // An approval before the balance sheet date is refused; one after today is kept, and waits.
    expect((await send('PUT', `${base}/approval`, { approvalDate: '2025-12-30' })).status).toBe(422);
    expect((await send('PUT', `${base}/approval`, { approvalDate: addDays(today(), 3), signingDirector: 'Jo Example', registeredOffice: '1 Example Street, Exampleton' })).status).toBe(200);
    const waiting = (await readiness()).blockers;
    expect(waiting.map((b) => b.key)).toEqual(['approval-date']);
    expect(waiting[0]!.text).toMatch(/in the future/);
    expect((await send('PUT', `${base}/approval`, { approvalDate: '2026-03-14' })).status).toBe(200);
    expect(await readiness()).toMatchObject({ ready: true, blockers: [], approval: { date: '2026-03-14', director: 'Jo Example', registeredOffice: '1 Example Street, Exampleton' } });

    const res = await get(`${base}/ixbrl`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/xhtml+xml; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="accounts-${CO}-2025-12-31.xhtml"`);
    const root = parseXml(await res.text());
    expect(textOf(facts(root, 'bus:EntityCurrentLegalOrRegisteredName')[0]!)).toBe('Example Studio & Sons Ltd');
    // Whole pounds: 10,799.65 and 5,000.40.
    expect(valueOf(fact(root, 'core:Equity', 'current-instant')!)).toBe(10_800);
    expect(valueOf(fact(root, 'core:Equity', 'prior-instant')!)).toBe(5_000);
    expect(facts(root, 'core:ProfitLoss')).toHaveLength(0);
    // Nothing is recorded as filed by making it.
    expect(app.ctx.store.company(CO)!.books!.filings).toEqual([]);

    // The one for HMRC waits for what the company did: said in the readiness, and refused until then.
    const forHmrc = async (q = '') => (await (await get(`${base}/ixbrl/readiness${q}`)).json()) as IxbrlReadiness;
    expect((await forHmrc()).profitAndLoss).toMatchObject({ ready: false, blockers: [{ key: 'principal-activities' }] });
    expect(await forHmrc('?profitAndLoss=1')).toMatchObject({ ready: false, blockers: [{ key: 'principal-activities' }] });
    expect((await get(`${base}/ixbrl?profitAndLoss=1`)).status).toBe(422);
    expect((await send('PUT', `${base}/approval`, { principalActivities: 'Pottery classes' })).status).toBe(200);
    expect(await forHmrc('?profitAndLoss=1')).toMatchObject({ ready: true, profitAndLoss: { ready: true, blockers: [] }, approval: { date: '2026-03-14', principalActivities: 'Pottery classes' } });

    const withProfit = parseXml(await (await get(`${base}/ixbrl?profitAndLoss=1`)).text());
    expect(valueOf(fact(withProfit, 'core:TurnoverRevenue', 'current-period')!)).toBe(6_000);
    expect(valueOf(fact(withProfit, 'core:OtherOperatingExpensesFormat2', 'current-period')!)).toBe(201);
    expect(valueOf(fact(withProfit, 'core:ProfitLoss', 'current-period')!)).toBe(5_799);
  });

  it('keeps the approval when the notes are saved again by a form that does not know of it', async () => {
    const notes = { offBalanceSheet: { none: true }, commitments: { none: true }, directors: { none: true }, notExcluded: true, particulars: { registeredIn: 'england-and-wales', type: 'private-limited-by-shares', notWoundUp: true } };
    expect((await send('PUT', `/api/companies/${CO}/accounts-notes`, { periodEnd: '2025-12-31', notes })).status).toBe(200);
    expect((await readiness()).approval).toMatchObject({ date: '2026-03-14', director: 'Jo Example' });
  });

  it('is not made from books that start after the period before, until its balance sheet is recorded: that is not nothing', async () => {
    const { store } = app.ctx;
    const was = store.company(CO)!;
    // The same company, taken over on 1 January 2025: its opening balances are of that day.
    await store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, ledgerFrom: '2025-01-01', accountsNotes: c!.books!.accountsNotes!.map((x) => ({ ...x, previousQualified: true })) } }), 'test');
    const opening = await store.putJournal({ id: 'jnl_00000000000a', companyId: CO, date: '2025-01-01', memo: 'Opening balances', opening: true, lines: [{ ledger: 'bank:studio-bank', amount: 5_000.4 }, { ledger: 'retained-earnings', amount: -5_000.4 }], createdBy: 'owner', createdAt: stamp, updatedAt: stamp }, 'test');
    const r = await readiness();
    expect(r.blockers.map((b) => b.key)).toEqual(['comparative']);
    expect(r.blockers[0]!.text).toMatch(/31 December 2024.*not known/);
    const refused = await get(`${base}/ixbrl`);
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { blockers: { key: string }[] }).blockers.map((b) => b.key)).toEqual(['comparative']);
    const sheet = (await (await get(`/api/companies/${CO}/accounts?period=2025-12-31`)).json()) as { comparative: { sheet: string }; balanceSheet: { lines: { line: string; prior?: number }[] } };
    expect(sheet.comparative.sheet).toBe('unknown');
    expect(sheet.balanceSheet.lines.every((l) => l.prior === undefined)).toBe(true);
    // Filed with no lines, it is no better known; with one line left out, that is what is missing.
    const lines = { A: 0, B: 0, C: 5_000, D: 0, E: 0, F: 5_000, G: 5_000, H: 0, I: 0, J: 0, K: 5_000 };
    const filing = (figures?: object) => store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, filings: [{ id: 'fil_00000000000a', kind: 'accounts', periodStart: '2024-01-01', periodEnd: '2024-12-31', filedOn: '2025-03-01', ...(figures ? { figures } : {}), addedBy: 'owner' }] as NonNullable<Company['books']>['filings'] } }), 'test');
    await filing();
    expect((await readiness()).blockers.map((b) => b.key)).toEqual(['comparative']);
    const { H: _h, ...short } = lines;
    await filing(short);
    expect((await readiness()).blockers.map((b) => b.key)).toEqual(['comparative']);
    await filing(lines);
    expect(await readiness()).toMatchObject({ ready: true, profitAndLoss: { ready: false, blockers: [{ key: 'comparative-profit' }] } });
    expect(valueOf(fact(parseXml(await (await get(`${base}/ixbrl`)).text()), 'core:Equity', 'prior-instant')!)).toBe(5_000);
    expect((await get(`${base}/ixbrl?profitAndLoss=1`)).status).toBe(422);
    // Or with the opening balances as at the last day of the period before.
    await store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, filings: [] } }), 'test');
    await store.putJournal({ ...opening, date: '2024-12-31', updatedAt: '2024-01-02T00:00:00+00:00' }, 'test');
    expect((await readiness()).ready).toBe(true);
    expect(valueOf(fact(parseXml(await (await get(`${base}/ixbrl`)).text()), 'core:NetAssetsLiabilities', 'prior-instant')!)).toBe(5_000);
    // Without ledgerFrom set, an opening journal dated after the prior period's start still blocks ?profitAndLoss=1.
    await store.updateCompany(CO, (c) => ({ ...c!, books: { ...c!.books!, ledgerFrom: undefined } }), 'test');
    await store.putJournal({ ...opening, date: '2024-07-01', updatedAt: '2024-01-03T00:00:00+00:00' }, 'test');
    expect((await get(`${base}/ixbrl?profitAndLoss=1`)).status).toBe(422);
    await store.updateCompany(CO, () => was, 'test');
    await store.deleteJournal(opening.id, 'test');
  });

  it('is the owner’s to approve, and knows no period it does not have', async () => {
    const { token } = await app.ctx.tokens.create({ name: 'Reader', scopes: ['records'], days: 7 });
    expect((await send('PUT', `${base}/approval`, { approvalDate: '2026-03-15' }, { ...JSON_HEADERS, authorization: `Bearer ${token}` })).status).toBe(403);
    expect((await get(`/api/company-books/${CO}/accounts/2025-06-30/ixbrl`)).status).toBe(404);
    expect((await get(`/api/company-books/${CO}/accounts/last-year/ixbrl`)).status).toBe(400);
    expect((await get('/api/company-books/none/accounts/2025-12-31/ixbrl')).status).toBe(404);
  });
});
