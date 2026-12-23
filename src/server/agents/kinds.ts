// The agent jobs: what each one sees, which tools it gets, what it must return, and how its output
// becomes records through the validated write path. docs/AGENTS.md describes the contract.
//
// Privacy boundary, by construction:
//   research-instrument, research-provider, refresh-assumptions → web tools; prompts built only from
//     public identifiers (fund names, ISINs, provider names, asset classes, public account types);
//   insights-after-import, monthly-review, interpret-note, label-imports → the owner's data, and no
//     web tools. The first two read files their `prepare` writes: with the claude CLI's file tools,
//     or with the app's own (host-tools.ts) on any other provider.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ACCOUNT_TYPE_META } from '../../shared/accounts';
import { ACTION_KEY, ACTION_PAGE_IDS } from '../../shared/actions';
import { LABEL_BATCH } from '../../shared/api';
import { ASSUMPTION_DEFS, AssumptionSet, formatAssumptionValue } from '../../shared/assumptions';
import { addDays, endOfMonth, isISODate, today } from '../../shared/dates';
import { ACCOUNT_TYPES, ACTION_KINDS, ASSET_CLASSES, CONTEXT_KINDS, INSIGHT_KINDS, INSIGHT_PAGES, INSTRUMENT_TYPES, REVIEW_SECTIONS, type ImportRecord, type Insight, type Note, type ProposalInput, type Provenance, type Research } from '../../shared/schema';
import type { Analytics } from '../analytics';
import { nowISO } from '../fsutil';
import { ProposalProblems, type ProposalService } from '../proposals';
import { actionsFor, applyReviewActions, laterReviewWrote } from '../actions';
import { applyRecords, researchIdOf, type ApplyResult, type RecordBatch, type RecordInput } from '../records';
import type { Store } from '../store';
import type { AgentTool } from './claude';
import { buildDigest, buildMonthDigest, monthTransactionsFile } from './digest';
import { DIGEST_FILE, PAYMENTS_FILE } from './host-tools';
import { figureProblems, knownFigures, problemText, type FigureText, type KnownFigures } from './known-figures';

export const JOB_KINDS = ['research-instrument', 'research-provider', 'refresh-assumptions', 'insights-after-import', 'monthly-review', 'interpret-note', 'label-imports'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface JobContext {
  store: Store;
  analytics: Analytics;
  params: Record<string, unknown>;
  /** Empty scratch directory the job runs in. */
  scratch: string;
  /**
   * Where a job proposes fixes to the owner's data (docs/AGENTS.md, "Proposing fixes"): its
   * `apply` calls `proposals.create(input, provenance)` with the provenance it is given, and the
   * owner applies or dismisses each. A job never changes source facts itself.
   */
  proposals?: ProposalService;
}

export interface JobOutcome {
  summary: string;
  result?: ApplyResult;
}

/**
 * Thrown by a job's `prepare` when what it was asked to do has been done meanwhile: the job ends as
 * succeeded, with this as its summary, without calling Claude.
 */
export class NothingToDo extends Error {}

export interface JobReads {
  /** The files, by name in its scratch directory: the only ones the app's tools can see. */
  files: string[];
  /** How to look, said before the prompt: to the claude CLI, with its own file tools, and to any other provider, with the app's. */
  how: { native: string; host: string };
  /** The app's tool loop: the most calls, and the most characters of one result and of all of them. */
  maxSteps: number;
  maxResultChars: number;
  maxTotalChars: number;
}

export interface JobKindDef {
  kind: JobKind;
  promptVersion: string;
  /** "public": only public identifiers go in, web tools allowed. "personal": no web tools. */
  privacy: 'public' | 'personal';
  tools: AgentTool[];
  label(ctx: Pick<JobContext, 'store' | 'params'>): string;
  systemPrompt: string;
  output: z.ZodType;
  /** The files `prepare` writes for it to read, and how: with the claude CLI's own tools, or the app's (host-tools.ts). */
  reads?: JobReads;
  /** What the model is given. Throws `NothingToDo` when nothing is left for it to do. */
  prepare(ctx: JobContext): Promise<string> | string;
  /**
   * What is wrong with an answer that the app can check (figures it cannot find): asked once more
   * with them, and what is still wrong goes to `apply` (docs/AGENTS.md, "Checking a review").
   */
  check?(ctx: JobContext, output: unknown): Promise<string[]> | string[];
  /** The request for that second answer. */
  recheck?(problems: string[], previous: unknown): string;
  apply(ctx: JobContext, output: unknown, provenance: Provenance, unresolved?: string[]): Promise<JobOutcome>;
}

// ─── Shared output pieces ────────────────────────────────────────────────────────────────────────

const Source = z.object({ title: z.string(), url: z.string(), publisher: z.string().nullable(), quote: z.string().nullable() });
const Conf = z.enum(['high', 'medium', 'low']);
const sourcesOf = (list: z.infer<typeof Source>[]) =>
  list
    .filter((s) => /^https?:\/\//.test(s.url))
    .slice(0, 8)
    .map((s) => ({ title: s.title.slice(0, 300), url: s.url, ...(s.publisher ? { publisher: s.publisher.slice(0, 120) } : {}), ...(s.quote ? { quote: s.quote.slice(0, 600) } : {}), retrievedOn: today() }));
const isDate = (s: string | null | undefined): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

const RESEARCH_SYSTEM = `You research public facts about UK investment funds, savings and investment providers, and the UK economy, for a private personal-finance app.
You know only the public identifiers in the request (fund names, ISINs, provider names, asset classes, kinds of account). You know nothing about the person the app belongs to, and you must not try to find out.
- Use WebSearch and WebFetch. Verify key figures on primary pages rather than relying on search snippets alone: the fund manager's factsheet and KID/KIID; the provider's own rates and charges pages; the Bank of England, ONS, OBR and gov.uk; the publisher's own capital market assumptions.
- Report only figures you found on a page. For each, give the page URL, its title and publisher, and quote the exact short text that supports the key figure.
- Stay within the search and fetch step budget given in the request (at most 10–12 WebSearch/WebFetch calls unless the request gives another cap). Stop searching once the main figures are verified or the budget is spent: return the verified figures you have, set unverified fields to null, and note what was paywalled, blocked, or missing in notes rather than looping on dead ends.
- Percentages are decimal fractions (0.22% → 0.0022; 6.5% → 0.065). Returns over more than a year are annualised. Dates are YYYY-MM-DD.
- Use null for anything you could not find. Never guess or fill gaps from memory.
- Where sources disagree, prefer the most recent primary source, record the conflicting figure and publisher in notes, and widen any range or lower confidence when the disagreement is material.`;

const ANALYSIS_SYSTEM = `You are the analyst of a private UK personal-finance app. Read digest.json (the app's own computed figures about the owner's money) and write a few short, specific insights.
- Inference, not calculation: interpret and connect the digest's figures. Never recompute totals differently or invent numbers; quote figures as the digest gives them.
- Every insight cites evidence: ids that appear in the digest (transaction ids, account ids, context ids; a payslip's payslipId as "payslip", an HMRC record's id or recordId as "hmrc", an agreement's, company's or job's id as "agreement", "company" or "employment") or "computed" metrics named after digest fields with their values.
- Things dated after the period under review (a tax code issued since, pay owed now) are what has happened since: say so when you mention them.
- UK context: tax years run 6 April to 5 April; ISA, LISA and pension allowances; the Personal Savings Allowance.
- A Lifetime ISA's bonus (taxYear.lisa): bonusEarned is what the year's payments earn, bonusReceived what has arrived for them, and bonusStillDue the rest. Only bonusStillDue is still to come.
- Not regulated advice: say what the data shows and what may be worth considering. Never recommend specific products or providers.
- Respect coverage: where completeData is false or an account's data is missing, say so or avoid the conclusion.
- A balance or value marked estimated is a rough figure (often one the owner gave), not a statement figure: draw nothing from its precision. A null figure is not known; never read it as zero.
- One to three sentences each, British English, plain words, no hype, no exclamation marks. Address the owner as "you".
- Do not repeat earlier insights (in the digest) unless something changed; weigh the owner's feedback on them.
- Confidence "high" only when the data clearly shows it. Return fewer insights, or none, rather than weak ones.`;

/** What a finding rests on, as Claude gives it: ids from the digest, or a computed figure by its digest path. */
const EvidenceOut = z.object({
  type: z.enum(['transactions', 'account', 'context', 'research', 'assumption', 'payslip', 'hmrc', 'agreement', 'company', 'employment', 'computed']),
  ids: z.array(z.string()).nullable(),
  id: z.string().nullable(),
  metric: z.string().nullable(),
  value: z.number().nullable(),
  label: z.string().nullable(),
});

const InsightOut = z.object({
  kind: z.enum(INSIGHT_KINDS),
  pages: z.array(z.enum(INSIGHT_PAGES)).min(1),
  subject: z.object({ accountId: z.string().nullable(), instrumentId: z.string().nullable(), category: z.string().nullable(), taxYear: z.string().nullable(), month: z.string().nullable() }),
  title: z.string(),
  body: z.string(),
  confidence: Conf,
  evidence: z.array(EvidenceOut),
  expiresInDays: z.number().int().nullable(),
});
const InsightsOut = z.object({ insights: z.array(InsightOut).max(8) });

/** Keep only evidence that resolves to records that exist. */
function evidenceResolver(store: Store): (list: z.infer<typeof EvidenceOut>[]) => Insight['evidence'] {
  const accounts = new Set(store.accounts.map((a) => a.id));
  const context = new Set(store.context.map((c) => c.id));
  const research = new Set(store.research.map((r) => r.id));
  const assumptions = new Set(store.assumptions.map((a) => a.id));
  // Records an insight may cite by id, each checked to exist.
  const cited = {
    payslip: new Set(store.payslips.map((x) => x.id)),
    hmrc: new Set(store.hmrc.map((x) => x.id)),
    agreement: new Set(store.agreements.map((x) => x.id)),
    company: new Set(store.companies.map((x) => x.id)),
    employment: new Set(store.employments.map((x) => x.id)),
  };
  return (list) => {
    const evidence: Insight['evidence'] = [];
    for (const e of list) {
      const label = e.label?.slice(0, 200) ?? undefined;
      if (e.type === 'transactions') {
        const ids = (e.ids ?? (e.id ? [e.id] : [])).filter((id) => store.transaction(id));
        if (ids.length) evidence.push({ type: 'transactions', ids: ids.slice(0, 200), ...(label ? { label } : {}) });
      } else if (e.type === 'account' && e.id && accounts.has(e.id)) evidence.push({ type: 'account', id: e.id, ...(label ? { label } : {}) });
      else if (e.type === 'context' && e.id && context.has(e.id)) evidence.push({ type: 'context', id: e.id, ...(label ? { label } : {}) });
      else if (e.type === 'research' && e.id && research.has(e.id)) evidence.push({ type: 'research', id: e.id, ...(label ? { label } : {}) });
      else if (e.type === 'assumption' && e.id && assumptions.has(e.id)) evidence.push({ type: 'assumption', id: e.id, ...(label ? { label } : {}) });
      else if ((e.type === 'payslip' || e.type === 'hmrc' || e.type === 'agreement' || e.type === 'company' || e.type === 'employment') && e.id && cited[e.type].has(e.id)) evidence.push({ type: e.type, id: e.id, ...(label ? { label } : {}) });
      else if (e.type === 'computed' && e.metric) evidence.push({ type: 'computed', metric: e.metric.slice(0, 120), ...(e.value !== null ? { value: e.value } : {}), ...(label ? { label } : {}) });
    }
    return evidence;
  };
}

/** Keep only evidence that resolves; drop insights left with none. */
function toInsightRecords(store: Store, list: z.infer<typeof InsightOut>[], defaults: { period?: { from: string; to: string } }): { records: RecordInput[]; dropped: number } {
  const accounts = new Set(store.accounts.map((a) => a.id));
  const instruments = new Set(store.instruments.map((i) => i.id));
  const resolve = evidenceResolver(store);
  const records: RecordInput[] = [];
  let dropped = 0;
  for (const i of list) {
    const evidence = resolve(i.evidence);
    if (!evidence.length || !i.title.trim()) {
      dropped++;
      continue;
    }
    const subject: Insight['subject'] = {};
    if (i.subject.accountId && accounts.has(i.subject.accountId)) subject.accountId = i.subject.accountId;
    if (i.subject.instrumentId && instruments.has(i.subject.instrumentId)) subject.instrumentId = i.subject.instrumentId;
    if (i.subject.category) subject.category = i.subject.category;
    if (i.subject.taxYear && /^\d{4}\/\d{2}$/.test(i.subject.taxYear)) subject.taxYear = i.subject.taxYear;
    if (i.subject.month && /^\d{4}-\d{2}$/.test(i.subject.month)) subject.month = i.subject.month;
    records.push({
      type: 'insight',
      record: {
        kind: i.kind,
        pages: [...new Set(i.pages)],
        subject,
        title: i.title.slice(0, 160),
        body: i.body.slice(0, 4000),
        evidence,
        confidence: i.confidence,
        ...(defaults.period ? { period: defaults.period } : {}),
        expiresOn: addDays(today(), Math.min(Math.max(i.expiresInDays ?? 45, 7), 400)),
      },
    });
  }
  return { records, dropped };
}

async function writeDigest(ctx: JobContext, digest: unknown): Promise<void> {
  await writeFile(path.join(ctx.scratch, DIGEST_FILE), JSON.stringify(digest, null, 1));
}

// ─── research-instrument ─────────────────────────────────────────────────────────────────────────

const Nr = z.number().nullable();
const InstrumentOut = z.object({
  identity: z.object({ name: z.string().nullable(), isin: z.string().nullable(), ticker: z.string().nullable(), type: z.enum(INSTRUMENT_TYPES).nullable(), manager: z.string().nullable(), currency: z.string().nullable() }),
  facts: z.object({
    asOf: z.string().nullable(),
    ocf: Nr,
    transactionCosts: Nr,
    allocation: z.object({ equity: Nr, bond: Nr, cash: Nr, property: Nr, commodity: Nr, other: Nr }).nullable(),
    regions: z.array(z.object({ region: z.string(), weight: z.number() })),
    benchmark: z.string().nullable(),
    launchDate: z.string().nullable(),
    distribution: z.enum(['accumulation', 'income']).nullable(),
    riskIndicator: z.number().int().nullable(),
    fundSizeGbp: Nr,
    sources: z.array(Source),
    confidence: Conf,
  }),
  performance: z
    .object({
      periodEnd: z.string().nullable(),
      currency: z.string().nullable(),
      returns: z.object({ y1: Nr, y3: Nr, y5: Nr, y10: Nr, sinceLaunch: Nr }),
      benchmarkReturns: z.object({ y1: Nr, y3: Nr, y5: Nr, y10: Nr, sinceLaunch: Nr }).nullable(),
      calendarYears: z.array(z.object({ year: z.number().int(), return: z.number() })),
      volatility: z.object({ y3: Nr, y5: Nr }),
      maxDrawdown: Nr,
      sources: z.array(Source),
      confidence: Conf,
    })
    .nullable(),
  observation: z.object({ title: z.string(), body: z.string(), confidence: Conf }).nullable(),
  notes: z.string(),
});

const compact = <T extends Record<string, number | null>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as Record<string, number>;

const researchInstrument: JobKindDef = {
  kind: 'research-instrument',
  promptVersion: 'research-instrument-2',
  privacy: 'public',
  tools: ['WebSearch', 'WebFetch'],
  label: ({ store, params }) => `Research ${store.instrument(String(params.instrumentId))?.name ?? String(params.instrumentId)}`,
  systemPrompt: RESEARCH_SYSTEM,
  output: InstrumentOut,
  prepare({ store, params }) {
    const i = store.instrument(String(params.instrumentId));
    if (!i) throw new Error(`Unknown instrument ${String(params.instrumentId)}`);
    // Public identifiers only.
    return [
      `Research this investment. Today is ${today()}.`,
      `- Name: ${i.name}`,
      i.isin ? `- ISIN: ${i.isin}` : '',
      i.ticker ? `- Ticker: ${i.ticker}` : '',
      i.type ? `- Type: ${i.type.replace(/_/g, ' ')}` : '',
      i.manager ? `- Manager: ${i.manager}` : '',
      '',
      'Budget: at most 8–10 WebSearch/WebFetch calls in total. If the manager factsheet or KID is paywalled, region-gated, or missing after two attempts, return the verified figures you have, leave unverified fields null, and note the gap or any source conflict in notes.',
      '',
      'Find:',
      '1. Identity: confirm the ISIN and the share class (accumulation or income), currency, manager and type.',
      '2. From the latest factsheet and KID: ongoing charges figure (OCF), transaction costs if disclosed, asset allocation by class (equity, bond, cash, property, commodity, other; fractions summing to 1), regional split of the equity part if shown, benchmark, launch date, the KID summary risk indicator (1-7), fund size in GBP if shown, and the factsheet date (asOf).',
      '3. Historical performance to the latest month end in GBP: annualised returns over 1, 3, 5 and 10 years and since launch; the benchmark’s if shown; calendar-year returns for the last 5 years; annualised volatility over 3 or 5 years if published (else null); maximum drawdown if published.',
      '4. observation: one short, well-supported remark about its cost or make-up compared with typical UK funds of its kind, or null.',
    ]
      .filter(Boolean)
      .join('\n');
  },
  async apply({ store, params }, raw, provenance) {
    const out = InstrumentOut.parse(raw);
    const i = store.instrument(String(params.instrumentId))!;
    const records: RecordInput[] = [];
    // Fill identity blanks only; never overwrite what is there.
    const identity: Record<string, unknown> = {};
    if (!i.isin && out.identity.isin && /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(out.identity.isin) && !store.instruments.some((x) => x.isin === out.identity.isin)) identity.isin = out.identity.isin;
    if (!i.ticker && out.identity.ticker) identity.ticker = out.identity.ticker.slice(0, 20);
    if (!i.type && out.identity.type) identity.type = out.identity.type;
    if (!i.manager && out.identity.manager) identity.manager = out.identity.manager;
    if (!i.currency && out.identity.currency && /^[A-Z]{3}$/.test(out.identity.currency)) identity.currency = out.identity.currency;
    if (Object.keys(identity).length) records.push({ type: 'instrument', record: { id: i.id, name: i.name, aliases: [], ...identity } });
    const f = out.facts;
    let factsId: string | undefined;
    const factSources = sourcesOf(f.sources);
    if (isDate(f.asOf) && factSources.length) {
      let allocation: Record<string, number> | undefined;
      if (f.allocation) {
        const a = compact(f.allocation);
        const total = Object.values(a).reduce((s, v) => s + v, 0);
        if (total > 0.9 && total < 1.1) allocation = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Math.round((v / total) * 10_000) / 10_000]));
      }
      const regionsTotal = f.regions.reduce((s, r) => s + r.weight, 0);
      const data = {
        ...(f.ocf !== null && f.ocf >= 0 && f.ocf < 0.05 ? { ocf: f.ocf } : {}),
        ...(f.transactionCosts !== null && Math.abs(f.transactionCosts) < 0.05 ? { transactionCosts: f.transactionCosts } : {}),
        ...(allocation ? { allocation } : {}),
        ...(f.regions.length && regionsTotal > 0.9 && regionsTotal < 1.1 ? { regions: Object.fromEntries(f.regions.map((r) => [r.region, r.weight])) } : {}),
        ...(f.benchmark ? { benchmark: f.benchmark } : {}),
        ...(isDate(f.launchDate) ? { launchDate: f.launchDate } : {}),
        ...(f.distribution ? { distribution: f.distribution } : {}),
        ...(f.riskIndicator !== null && f.riskIndicator >= 1 && f.riskIndicator <= 7 ? { riskIndicator: f.riskIndicator } : {}),
        ...(f.fundSizeGbp !== null && f.fundSizeGbp >= 0 ? { fundSizeGbp: f.fundSizeGbp } : {}),
        ...(out.identity.isin ? { isin: out.identity.isin } : {}),
        ...(out.identity.name ? { name: out.identity.name } : {}),
      };
      const rec = { kind: 'instrument.facts' as const, subject: { instrumentId: i.id }, asOf: f.asOf, sources: factSources, confidence: f.confidence, data, ...(out.notes ? { notes: out.notes.slice(0, 2000) } : {}) };
      factsId = researchIdOf(rec);
      records.push({ type: 'research', record: rec });
    }
    const p = out.performance;
    if (p && isDate(p.periodEnd) && sourcesOf(p.sources).length && Object.values(p.returns).some((v) => v !== null)) {
      records.push({
        type: 'research',
        record: {
          kind: 'instrument.performance',
          subject: { instrumentId: i.id },
          asOf: p.periodEnd,
          sources: sourcesOf(p.sources),
          confidence: p.confidence,
          data: {
            currency: p.currency && /^[A-Z]{3}$/.test(p.currency) ? p.currency : 'GBP',
            periodEnd: p.periodEnd,
            returns: compact(p.returns),
            ...(p.benchmarkReturns ? { benchmarkReturns: compact(p.benchmarkReturns) } : {}),
            calendarYears: p.calendarYears.filter((c) => c.year > 1900 && Math.abs(c.return) < 10).slice(-10),
            volatility: compact(p.volatility),
            ...(p.maxDrawdown !== null && p.maxDrawdown <= 0 && p.maxDrawdown >= -1 ? { maxDrawdown: p.maxDrawdown } : {}),
          },
        },
      });
    }
    if (out.observation && factsId) {
      records.push({
        type: 'insight',
        record: { kind: 'fund', pages: ['investments'], subject: { instrumentId: i.id }, title: out.observation.title.slice(0, 160), body: out.observation.body.slice(0, 4000), evidence: [{ type: 'research', id: factsId, label: 'fund research' }], confidence: out.observation.confidence, expiresOn: addDays(today(), 180) },
      });
    }
    if (!records.length) return { summary: `Found nothing usable for ${i.name}${out.notes ? `: ${out.notes.slice(0, 200)}` : ''}` };
    const result = await applyRecords(store, { provenance, supersede: true, records } satisfies RecordBatch);
    return { summary: `${i.name}: ${result.written.filter((w) => w.type === 'research').length} research record(s)${factsId ? '' : ', no factsheet found'}`, result };
  },
};

// ─── research-provider ───────────────────────────────────────────────────────────────────────────

const ProviderOut = z.object({
  rates: z
    .object({
      asOf: z.string().nullable(),
      products: z.array(z.object({ name: z.string(), accountType: z.enum(ACCOUNT_TYPES).nullable(), aer: z.number(), variable: z.boolean(), bonus: Nr, bonusEndsOn: z.string().nullable(), conditions: z.string().nullable() })),
      sources: z.array(Source),
      confidence: Conf,
    })
    .nullable(),
  fees: z
    .object({
      asOf: z.string().nullable(),
      tiers: z.array(z.object({ upToGbp: Nr, rate: z.number() })),
      capGbpPerYear: Nr,
      fixedGbpPerYear: Nr,
      accountTypes: z.array(z.enum(ACCOUNT_TYPES)),
      notes: z.string().nullable(),
      sources: z.array(Source),
      confidence: Conf,
    })
    .nullable(),
  notes: z.string(),
});

const researchProvider: JobKindDef = {
  kind: 'research-provider',
  promptVersion: 'research-provider-3',
  privacy: 'public',
  tools: ['WebSearch', 'WebFetch'],
  label: ({ store, params }) => `Research ${store.institution(String(params.institutionId))?.name ?? String(params.institutionId)} rates and charges`,
  systemPrompt: RESEARCH_SYSTEM,
  output: ProviderOut,
  prepare({ store, params }) {
    const inst = store.institution(String(params.institutionId));
    if (!inst) throw new Error(`Unknown institution ${String(params.institutionId)}`);
    // The kinds of account held there, by type only: never names, numbers or balances.
    const types = [...new Set(store.accounts.filter((a) => a.institutionId === inst.id && a.status === 'open').map((a) => a.type))];
    return [
      `Research this UK provider. Today is ${today()}.`,
      `- Provider: ${inst.name}${inst.website ? ` (${inst.website})` : ''}`,
      `- Kinds of account to cover: ${types.map((t) => `${ACCOUNT_TYPE_META[t].label} (${t})`).join('; ') || 'any'}`,
      '',
      'Budget: at most 8–10 WebSearch/WebFetch calls in total. If a rate table or fee schedule is behind login, blocked, or missing after two attempts, return the verified products or tiers you found, leave unverified parts null, and note the gap or any conflicting figures in notes.',
      '',
      'Find:',
      '1. rates: the current AER of its savings products of those kinds, whether variable, any introductory bonus included and when it ends, and conditions (notice, withdrawals, minimums). Null if none of those kinds pay interest.',
      '2. fees: its charges for investment or pension accounts of those kinds: percentage platform fee tiers by account value (upToGbp null on the last tier), any annual cap, any flat yearly fee, and which account types they apply to. Null if none of those kinds charge.',
      'Use the provider’s own pages first.',
    ].join('\n');
  },
  async apply({ store, params }, raw, provenance) {
    const out = ProviderOut.parse(raw);
    const inst = store.institution(String(params.institutionId))!;
    const records: RecordInput[] = [];
    if (out.rates && isDate(out.rates.asOf) && sourcesOf(out.rates.sources).length && out.rates.products.length) {
      records.push({
        type: 'research',
        record: {
          kind: 'provider.rates',
          subject: { institutionId: inst.id },
          asOf: out.rates.asOf,
          sources: sourcesOf(out.rates.sources),
          confidence: out.rates.confidence,
          data: {
            products: out.rates.products
              .filter((p) => p.aer >= 0 && p.aer < 0.25)
              .map((p) => ({ name: p.name, variable: p.variable, aer: p.aer, ...(p.accountType ? { accountType: p.accountType } : {}), ...(p.bonus !== null ? { bonus: p.bonus } : {}), ...(isDate(p.bonusEndsOn) ? { bonusEndsOn: p.bonusEndsOn } : {}), ...(p.conditions ? { conditions: p.conditions } : {}) })),
          },
        },
      });
    }
    if (out.fees && isDate(out.fees.asOf) && sourcesOf(out.fees.sources).length && (out.fees.tiers.length || out.fees.fixedGbpPerYear !== null)) {
      records.push({
        type: 'research',
        record: {
          kind: 'provider.fees',
          subject: { institutionId: inst.id },
          asOf: out.fees.asOf,
          sources: sourcesOf(out.fees.sources),
          confidence: out.fees.confidence,
          data: {
            tiers: out.fees.tiers.filter((t) => t.rate >= 0 && t.rate < 0.05).map((t) => ({ rate: t.rate, ...(t.upToGbp !== null && t.upToGbp > 0 ? { upToGbp: t.upToGbp } : {}) })),
            ...(out.fees.capGbpPerYear !== null ? { capGbpPerYear: out.fees.capGbpPerYear } : {}),
            ...(out.fees.fixedGbpPerYear !== null ? { fixedGbpPerYear: out.fees.fixedGbpPerYear } : {}),
            ...(out.fees.accountTypes.length ? { accountTypes: out.fees.accountTypes } : {}),
            ...(out.fees.notes ? { notes: out.fees.notes } : {}),
          },
        },
      });
    }
    if (!records.length) return { summary: `Found no current rates or charges for ${inst.name}${out.notes ? `: ${out.notes.slice(0, 200)}` : ''}` };
    const result = await applyRecords(store, { provenance, supersede: false, records });
    return { summary: `${inst.name}: ${records.map((r) => (r.type === 'research' ? r.record.kind : r.type)).join(', ')}`, result };
  },
};

// ─── refresh-assumptions ─────────────────────────────────────────────────────────────────────────

const AssumptionsOut = z.object({
  indicators: z.array(
    z.object({ indicator: z.enum(['cpi', 'earnings', 'bank-rate', 'house-prices', 'gilt-yield']), basis: z.enum(['latest', 'forecast', 'target']), value: z.number(), period: z.string(), publisher: z.string(), asOf: z.string(), sources: z.array(Source) }),
  ),
  outlooks: z.array(
    z.object({ assetClass: z.enum(ASSET_CLASSES), publisher: z.string(), horizonYears: z.number().int(), currency: z.string(), expectedReturnNominal: Nr, expectedReturnReal: Nr, rangeLow: Nr, rangeHigh: Nr, volatility: Nr, asOf: z.string(), sources: z.array(Source) }),
  ),
  assumptions: z.array(
    z.object({
      key: z.string(),
      assetClass: z.enum(ASSET_CLASSES).nullable(),
      value: z.number(),
      low: z.number(),
      high: z.number(),
      rationale: z.string(),
      basedOn: z.array(z.object({ type: z.enum(['indicator', 'outlook']), index: z.number().int() })),
      sources: z.array(Source),
    }),
  ),
  notes: z.string(),
});

export const REFRESHABLE_KEYS = ['inflation', 'earnings.growth', 'return.expected', 'return.volatility', 'withdrawal.rate', 'property.growth'];

const refreshAssumptions: JobKindDef = {
  kind: 'refresh-assumptions',
  promptVersion: 'refresh-assumptions-2',
  privacy: 'public',
  tools: ['WebSearch', 'WebFetch'],
  label: () => 'Refresh modelling assumptions from current research',
  systemPrompt: RESEARCH_SYSTEM,
  output: AssumptionsOut,
  prepare({ store }) {
    const set = new AssumptionSet(store.assumptions, today());
    // Asset classes held, as classes only (no amounts).
    const classes = [...new Set(['equity', 'bond', 'cash', ...store.instruments.flatMap((i) => Object.keys(i.allocation ?? {}))])];
    const current = REFRESHABLE_KEYS.flatMap((key) =>
      key.startsWith('return.')
        ? classes.map((c) => {
            const r = set.resolve(key, { assetClass: c as (typeof ASSET_CLASSES)[number] });
            return `- ${key} (${c}): ${formatAssumptionValue(key, r.value)} — ${r.source === 'fallback' ? 'app fallback' : (r.record?.source ?? r.source)}`;
          })
        : [`- ${key}: ${formatAssumptionValue(key, set.resolve(key).value)} — ${set.resolve(key).source === 'fallback' ? 'app fallback' : (set.resolve(key).record?.source ?? '')}`],
    );
    return [
      `Set long-run, forward-looking modelling assumptions for a UK household's financial projections, from current published evidence. Today is ${today()}.`,
      `Asset classes to cover: ${classes.join(', ')}.`,
      '',
      'Budget: at most 16–20 WebSearch/WebFetch calls in total across all indicators, outlooks, and keys. Prefer multi-asset capital market assumption pages that cover several asset classes in one fetch. If a publisher report is paywalled or unreachable after two attempts, move on, return the verified indicators, outlooks, and assumptions you can support, and note any gaps or publisher disagreements in notes (widening ranges where publishers diverge).',
      '',
      'For each key, propose a value and a plausible range (the 10th to 90th percentile of the long-run average), with the sources and your reasoning:',
      '- inflation: UK CPI inflation a year over the long run (the Bank of England target, OBR and market-implied figures are the evidence).',
      '- earnings.growth: UK average earnings growth a year over the long run, nominal (OBR long-term assumptions).',
      '- return.expected, per asset class: expected nominal annual return in GBP, before fund charges, over 10+ years. Use published capital market assumptions from several major managers (e.g. Vanguard, BlackRock, J.P. Morgan, Schroders) and long-run history; record each outlook you use under outlooks.',
      '- return.volatility, per asset class: annualised volatility.',
      '- withdrawal.rate: a sustainable initial withdrawal rate for a UK retiree over about 30 years, rising with inflation; cite UK-specific studies.',
      '- property.growth: UK house prices a year over the long run, nominal.',
      'Record the indicators (CPI, earnings, Bank Rate…) and outlooks you rely on under indicators and outlooks, and link each assumption to them with basedOn (by type and index).',
      '',
      'Current values, for reference only (do not anchor on them):',
      ...current,
    ].join('\n');
  },
  async apply({ store }, raw, provenance) {
    const out = AssumptionsOut.parse(raw);
    const records: RecordInput[] = [];
    const indicatorIds: (string | undefined)[] = [];
    const outlookIds: (string | undefined)[] = [];
    for (const i of out.indicators) {
      const sources = sourcesOf(i.sources);
      if (!isDate(i.asOf) || !sources.length || Math.abs(i.value) > 1) {
        indicatorIds.push(undefined);
        continue;
      }
      const rec = { kind: 'economy.indicator' as const, subject: { topic: i.indicator }, asOf: i.asOf, sources, confidence: 'medium' as const, data: { indicator: i.indicator, basis: i.basis, value: i.value, period: i.period.slice(0, 40), publisher: i.publisher } };
      indicatorIds.push(researchIdOf(rec));
      records.push({ type: 'research', record: rec });
    }
    for (const o of out.outlooks) {
      const sources = sourcesOf(o.sources);
      if (!isDate(o.asOf) || !sources.length || o.horizonYears < 1) {
        outlookIds.push(undefined);
        continue;
      }
      const rec = {
        kind: 'market.outlook' as const,
        subject: { assetClass: o.assetClass },
        asOf: o.asOf,
        sources,
        confidence: 'medium' as const,
        data: {
          assetClass: o.assetClass,
          publisher: o.publisher,
          horizonYears: Math.min(o.horizonYears, 50),
          currency: /^[A-Z]{3}$/.test(o.currency) ? o.currency : 'GBP',
          ...(o.expectedReturnNominal !== null ? { expectedReturnNominal: o.expectedReturnNominal } : {}),
          ...(o.expectedReturnReal !== null ? { expectedReturnReal: o.expectedReturnReal } : {}),
          ...(o.rangeLow !== null && o.rangeHigh !== null ? { range: { low: o.rangeLow, high: o.rangeHigh } } : {}),
          ...(o.volatility !== null ? { volatility: o.volatility } : {}),
        },
      };
      outlookIds.push(researchIdOf(rec));
      records.push({ type: 'research', record: rec });
    }
    const keys = new Set(ASSUMPTION_DEFS.map((d) => d.key));
    let skipped = 0;
    for (const a of out.assumptions) {
      if (!keys.has(a.key) || !REFRESHABLE_KEYS.includes(a.key) || a.low > a.value || a.high < a.value) {
        skipped++;
        continue;
      }
      const perClass = a.key.startsWith('return.');
      if (perClass && !a.assetClass) {
        skipped++;
        continue;
      }
      const basedOn = a.basedOn.map((b) => (b.type === 'indicator' ? indicatorIds[b.index] : outlookIds[b.index])).filter((x): x is string => Boolean(x));
      const evidence = sourcesOf(a.sources);
      if (!basedOn.length && !evidence.length) {
        skipped++;
        continue;
      }
      // Who the value rests on: the research it cites, then its own sources.
      const publishers = [...new Set([...a.basedOn.map((b) => (b.type === 'indicator' ? out.indicators[b.index]?.publisher : out.outlooks[b.index]?.publisher)), ...evidence.map((e) => e.publisher)].filter(Boolean))];
      records.push({
        type: 'assumption',
        record: {
          key: a.key,
          scope: perClass ? { kind: 'assetClass', assetClass: a.assetClass! } : { kind: 'global' },
          value: a.value,
          range: { low: a.low, high: a.high },
          asOf: today(),
          source: publishers.length ? `Research: ${publishers.join(', ')}`.slice(0, 300) : 'Research',
          evidence,
          basedOn,
          rationale: a.rationale.slice(0, 2000),
          status: 'active',
          reviewBy: addDays(today(), 182),
        },
      });
    }
    // Drop assumptions a validation problem would reject (e.g. out of bounds), rather than failing all.
    const ok = records.filter((r) => r.type !== 'assumption' || (r.record.value >= (ASSUMPTION_DEFS.find((d) => d.key === r.record.key)?.min ?? -Infinity) && r.record.value <= (ASSUMPTION_DEFS.find((d) => d.key === r.record.key)?.max ?? Infinity)));
    skipped += records.length - ok.length;
    if (!ok.length) return { summary: `No usable assumptions${out.notes ? `: ${out.notes.slice(0, 200)}` : ''}` };
    const result = await applyRecords(store, { provenance, supersede: false, records: ok });
    return { summary: `${result.written.filter((w) => w.type === 'assumption').length} assumption(s) and ${result.written.filter((w) => w.type === 'research').length} research record(s)${skipped ? `; ${skipped} proposal(s) skipped` : ''}`, result };
  },
};

// ─── insights-after-import and monthly-review ────────────────────────────────────────────────────

const insightsAfterImport: JobKindDef = {
  kind: 'insights-after-import',
  promptVersion: 'insights-after-import-7',
  privacy: 'personal',
  tools: ['Read'],
  reads: {
    files: [DIGEST_FILE],
    how: {
      native: 'Read ./digest.json with the Read tool.',
      host: 'digest.json is not in front of you: read its parts with read_section, starting with focus, then the parts the new imports bear on (pay, hmrc, terms, agreements, coverage, earlierInsights).',
    },
    maxSteps: 14,
    maxResultChars: 16_000,
    maxTotalChars: 120_000,
  },
  label: ({ params }) => `Insights from ${(params.importIds as string[] | undefined)?.length ?? 0} new import(s)`,
  systemPrompt: ANALYSIS_SYSTEM,
  output: InsightsOut,
  async prepare(ctx) {
    await writeDigest(ctx, buildDigest(ctx.store, ctx.analytics, { importIds: (ctx.params.importIds as string[]) ?? [] }));
    return [
      'digest.json holds the app’s own figures.',
      'Imports were just committed (digest.focus.imports). Write up to 4 insights about what they show that you (the owner) would want to know now:',
      'unusual or new spending, a regular payment that changed or stopped, income that looks late or different, a large one-off, allowance progress, or anything that looks like a data problem.',
      'For a payslip or an HMRC page, digest.pay and digest.hmrc show what it says, checked against your bank and HMRC; for a statement, digest.terms has the account\'s rates and limit as its documents give them.',
      'A schedule of payments (student finance, a tenancy, a council tax bill) is in digest.agreements: money in that one pays you (direction "in") is borrowing or that agreement\'s payment, not income, and a payment a loan makes for you is on the loan.',
      'Each import lists what it added (transactions, balances, holdings, figures). A screenshot of a value or holdings, a payslip or a voucher adds no transactions and is not empty; an import that added nothing at all was kept as a record of a document another import covers, not a failure.',
      'Pick the pages each belongs on (overview, spending, accounts, transactions, tax, investments, projections). Set expiresInDays to how long it stays useful. Return an empty list if nothing is notable.',
    ].join('\n');
  },
  async apply({ store }, raw, provenance) {
    const out = InsightsOut.parse(raw);
    const { records, dropped } = toInsightRecords(store, out.insights, {});
    if (!records.length) return { summary: dropped ? `No insights kept (${dropped} cited nothing that exists)` : 'Nothing notable' };
    const result = await applyRecords(store, { provenance, supersede: false, records });
    return { summary: `${records.length} insight(s)${dropped ? `; ${dropped} dropped for missing evidence` : ''}`, result };
  },
};

/** A change a month in review may propose to fix the data it read (docs/AGENTS.md, "Proposing fixes"). */
const ReviewChangeOut = z.object({
  kind: z.enum(['set_category', 'add_rule', 'set_note']),
  /** What in the data shows it, in a sentence or two. */
  why: z.string(),
  transaction: z.string().nullable(),
  category: z.string().nullable(),
  note: z.string().nullable(),
  rule: z.object({ name: z.string().nullable(), field: z.enum(['description', 'payee']), op: z.enum(['contains', 'equals', 'startsWith', 'regex']), value: z.string(), direction: z.enum(['in', 'out']).nullable() }).nullable(),
});

/** The parts of a month in review the current prompt writes, in order (docs/AGENTS.md, "monthly-review"). */
const REVIEW_PARTS = ['month', 'typical', 'worth', 'people', 'coming'] as const satisfies readonly (typeof REVIEW_SECTIONS)[number][];

/** Something a review asks the owner to do (actions.json). */
const ActionOut = z.object({
  key: z.string(),
  what: z.string(),
  why: z.string(),
  by: z.string().nullable(),
  where: z.enum(ACTION_PAGE_IDS).nullable(),
  kind: z.enum(ACTION_KINDS),
  evidence: z.array(EvidenceOut),
});

/** A month in review: the review itself, what to ask of the owner, what to watch next, how the last review's lines turned out, fixes to propose, and (for the latest month) notes for other pages. */
const MonthReviewOut = z.object({
  review: z.object({
    title: z.string(),
    keyPoints: z.array(z.object({ text: z.string(), evidence: z.array(EvidenceOut) })).max(3),
    sections: z.array(z.object({ id: z.enum(REVIEW_PARTS), heading: z.string(), body: z.string() })).max(REVIEW_PARTS.length),
    caveats: z.array(z.string()).max(3),
    confidence: Conf,
    evidence: z.array(EvidenceOut),
  }),
  actions: z.array(ActionOut).max(3),
  dropActions: z.array(z.object({ key: z.string(), reason: z.string() })).max(12),
  watch: z.array(z.string()).max(2),
  followUp: z.array(z.object({ watch: z.string(), outcome: z.enum(['happened', 'not-happened', 'unclear']), note: z.string().nullable() })).max(6),
  proposals: z.array(z.object({ title: z.string(), summary: z.string(), changes: z.array(ReviewChangeOut).max(40) })).max(3),
  insights: z.array(InsightOut).max(3),
  /** Where each £ figure in the text is from: a place in digest.json, or a payment's id (known-figures.ts looks each up). */
  figures: z.array(z.object({ figure: z.string(), path: z.string().nullable(), txId: z.string().nullable() })).max(80).default([]),
});

/** The parts of a month in review, in order (docs/AGENTS.md, "monthly-review"). */
const MONTH_REVIEW_SHAPE = [
  '   - "month" (Why the month looked like this): two or three short lines on what drove money in, spending and where the rest went. Not the table’s lines read back. Borrowing is never income: a Student Finance maintenance instalment is a loan for its term, about four months. A trip that spans months is one trip (digest.trips).',
  '   - "typical" (What moved): only the category groups and categories well outside their range (focus.categories, each with compared: median, low, high, months), each with why in a few words; and any pattern: a category in digest.spendingTrends, or a line earlier reviews watched that did not happen twice ("not-happened", or "open" in older reviews), as a judgement or a question ("Software has sat around £180 for four months against a £150 median: the new normal, or worth trimming?"). Never every line; never against one month or an average. Say how many months typical rests on when they are few.',
  '   - "worth" (Worth): one or two short lines from digest.verdictInputs.worthSplit: what was left over, what came from outside (an employer, tax relief, a bonus) and what the market did; "other" is borrowing, money to or from accounts not in the app, transfers that cross the month’s end, or values from another date. A value marked oldValuation rests on a valuation from another time: never call it flat or say it grew.',
  '   - "people" (People): gifts received and money paid back, by person, in a line or two. Skip it when there is little or nothing.',
  '   - "coming" (Coming up): what is due in the weeks after that needs preparing for (focus.coming, agreements, a rate ending). Skip it when it is routine.',
].join('\n');

/** What a review's text says its figures are from, beyond its own list: the evidence it gives, as places in the digest and payments. */
const sourcesIn = (list: z.infer<typeof EvidenceOut>[]): NonNullable<FigureText['sources']> =>
  list.flatMap((e): NonNullable<FigureText['sources']> => {
    if (e.type === 'computed') return e.metric ? [{ path: e.metric, txId: null }] : [];
    if (e.type !== 'transactions') return [];
    return (e.ids ?? (e.id ? [e.id] : [])).slice(0, 12).map((txId) => ({ path: null, txId }));
  });

/** Everything a review says to the owner that may quote a figure, each with the evidence it stands beside. */
const reviewTexts = (out: z.infer<typeof MonthReviewOut>): FigureText[] => {
  const whole = sourcesIn(out.review.evidence);
  return [
    { text: out.review.title, sources: whole },
    ...out.review.keyPoints.map((k) => ({ text: k.text, sources: [...sourcesIn(k.evidence), ...whole] })),
    ...out.review.sections.map((x) => ({ text: x.body, sources: whole })),
    ...out.review.caveats.map((text) => ({ text, sources: whole })),
    ...out.actions.flatMap((a) => [a.what, a.why].map((text) => ({ text, sources: sourcesIn(a.evidence) }))),
    ...[...out.dropActions.map((d) => d.reason), ...out.watch, ...out.followUp.map((f) => f.note ?? '')].map((text) => ({ text })),
  ];
};

/**
 * The £ figures of a review the app cannot trace (known-figures.ts), each as written, saying when it is
 * in the data but the review gives no source, or one that says otherwise.
 */
export function uncheckedFigures(output: unknown, known: KnownFigures): string[] {
  const out = MonthReviewOut.parse(output);
  return figureProblems(reviewTexts(out), out.figures, known).map(problemText);
}

/** What a review's actions are checked against: the day it is written, its mode, what was open and decided before it, and the alerts shown. */
interface ActionsSeen {
  writtenOn: string;
  catchUp: boolean;
  /** Open actions before this month's review, with their dates. */
  open: { key: string; by: string | null }[];
  decided: string[];
  alerts: string[];
}

/** An action that repeats a Self Assessment alert: the alerts own those deadlines. */
const SA_WORDS = /self.?assessment|tell hmrc|\bregister\b.*\b(hmrc|self.?assessment|tax)\b|\btax return\b|\bsa100\b|\b(file|send|pay)\b.*\b20\d\d\/\d\d\b.*\b(return|tax)\b/i;
const repeatsSaAlert = (seen: ActionsSeen, text: string) => seen.alerts.some((id) => id.startsWith('sa-')) && SA_WORDS.test(text);

/** An action's key names a record that exists, when its prefix says it names one (acct-, job-, cat-). */
function keyNamesRecord(store: Store, key: string): boolean {
  const ids: Record<string, string[]> = { acct: store.accounts.map((a) => a.id), job: store.employments.map((e) => e.id), cat: store.categories.map((c) => c.id) };
  const prefix = key.split('-')[0]!;
  const list = ids[prefix];
  if (!list) return true;
  const rest = key.slice(prefix.length + 1);
  return list.some((id) => rest === id || rest.startsWith(`${id}-`));
}

/**
 * What is wrong with a review's actions (docs/AGENTS.md, "monthly-review"), each prefixed "action: ":
 * a key off the grammar, too long or naming nothing; a date that is not one, or already gone (an open
 * action's own date carried unchanged excepted); an open action neither asked again nor dropped with a
 * reason, or both; one you decided asked again; one the Overview's alerts already ask; a key twice.
 */
export function actionProblems(store: Store, out: z.infer<typeof MonthReviewOut>, seen: ActionsSeen): string[] {
  if (seen.catchUp) return [];
  const problems: string[] = [];
  const keys = out.actions.map((a) => a.key);
  const openBy = new Map(seen.open.map((o) => [o.key, o.by]));
  for (const a of out.actions) {
    if (!ACTION_KEY.test(a.key) || a.key.length > 80) problems.push(`key "${a.key}" must be acct-, job-, payee-, tax-, cat- or plan- and words, lower case with hyphens, at most 80 characters`);
    else if (!keyNamesRecord(store, a.key)) problems.push(`key "${a.key}" names no ${a.key.startsWith('acct') ? 'account' : a.key.startsWith('job') ? 'job' : 'category'} id in the digest`);
    if (a.by && !(isISODate(a.by) && (a.by >= seen.writtenOn || openBy.get(a.key) === a.by))) problems.push(`"${a.what}": by ${a.by} is not a date from today (${seen.writtenOn}) on; give a later deadline, or null`);
    if (seen.decided.includes(a.key)) problems.push(`"${a.key}" is one the owner decided (digest.actions.decided): do not ask it again`);
    if (repeatsSaAlert(seen, `${a.key} ${a.what}`)) problems.push(`"${a.what}" repeats a Self Assessment alert the Overview already shows (asOfToday.alertsShown): leave it out`);
    if (!a.what.trim() || !a.why.trim()) problems.push(`"${a.key}" needs both what and why`);
  }
  for (const k of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) problems.push(`key "${k}" is used twice`);
  const drops = out.dropActions.filter((d) => d.reason.trim());
  for (const d of drops) if (keys.includes(d.key)) problems.push(`"${d.key}" is both asked again and dropped: one or the other`);
  const covered = new Set([...keys, ...drops.map((d) => d.key)]);
  const missing = seen.open.map((o) => o.key).filter((k) => !covered.has(k));
  if (missing.length) problems.push(`open actions neither asked again in actions nor dropped with a reason: ${missing.join(', ')}`);
  return problems.map((p) => `action: ${p}`);
}

/** What a review's actions are checked against: the digest's day, mode and alerts, and what was open and decided as the store has it now (you may decide one while the review is written). */
async function actionsSeen(store: Store, scratch: string, month: string): Promise<ActionsSeen> {
  type Seen = { writtenOn: string; mode: string; asOfToday?: { alertsShown?: { id: string }[] } | null };
  const text = await readFile(path.join(scratch, 'digest.json'), 'utf8').catch(() => null);
  const d: Seen = text ? (JSON.parse(text) as Seen) : { writtenOn: today(), mode: 'latest' };
  const { open, decided } = actionsFor(store.actions, month, d.writtenOn);
  return {
    writtenOn: d.writtenOn,
    catchUp: d.mode === 'catch-up',
    open: open.map((a) => ({ key: a.key, by: a.by ?? null })),
    decided: decided.map((a) => a.key),
    alerts: d.asOfToday?.alertsShown?.map((a) => a.id) ?? [],
  };
}

/**
 * Whether a month's review is written later: asked so, or not the last complete month (a review of an
 * earlier month never asks anything of today), unless the evaluation asks it as the latest.
 */
function writtenLater(ctx: Pick<JobContext, 'store' | 'analytics' | 'params'>): boolean {
  if (ctx.params.catchUp === true) return true;
  if (ctx.params.asLatest === true) return false;
  const month = String(ctx.params.month);
  const last = ctx.analytics.coverage().lastCompleteMonth;
  return (last !== null && last !== undefined && month < last) || laterReviewWrote(ctx.store.actions, month);
}

const monthlyReview: JobKindDef = {
  kind: 'monthly-review',
  promptVersion: 'monthly-review-9',
  privacy: 'personal',
  tools: ['Read', 'Grep', 'Glob'],
  reads: {
    files: [DIGEST_FILE, PAYMENTS_FILE],
    how: {
      native: 'Read ./digest.json with the Read tool. Search ./transactions.jsonl with Grep.',
      host: 'digest.json is not in front of you: read its parts with read_section, starting with verdictInputs, derived and focus, then history, cards, spendingTrends, payeesYear, trips, agreements, terms, pay, previousReview and earlierReviews. Search transactions.jsonl with search_payments.',
    },
    maxSteps: 24,
    maxResultChars: 16_000,
    maxTotalChars: 200_000,
  },
  label: ({ params }) => `Month in review: ${String(params.month)}${params.catchUp === true ? ' (written later)' : ''}`,
  systemPrompt: ANALYSIS_SYSTEM,
  output: MonthReviewOut,
  async prepare(ctx) {
    const month = String(ctx.params.month);
    const catchUp = writtenLater(ctx);
    await writeDigest(ctx, buildMonthDigest(ctx.store, ctx.analytics, { month, catchUp }));
    await writeFile(path.join(ctx.scratch, PAYMENTS_FILE), monthTransactionsFile(ctx.store, ctx.analytics, month));
    return [
      'digest.json holds the app’s own figures. transactions.jsonl holds every payment of the 24 months to the month’s end, one a line: search it to check a finding or follow one up (what else went to a payee, a person, an amount) before you rest anything on it.',
      `Review ${month}. digest.focus is the month as the app works it out by fixed rules, the figures the owner sees beside your review: explain why, never read its tables back. digest.verdictInputs is what your title rests on. digest.previousReview is the review of the month before, its parts in full; digest.earlierReviews is every one before that, in short, with what the owner made of each. digest.cards is each credit card’s year; digest.spendingTrends the categories whose last 3 months moved; digest.people the people the owner saved.`,
      ...(catchUp
        ? [`This review is written later, as of the end of ${month}: the digest and the file hold nothing after it. Write as at the end of ${month}: nothing of what came after, and no advice about today.`]
        : [
            'digest.asOfToday holds today’s figures, apart from the month’s: use them only for what to do now, and say they are today’s. asOfToday.alertsShown is what the Overview’s alerts already tell the owner, above your review. asOfToday.selfAssessment is what the app and the owner recorded for the tax years before, so you never raise a year that is settled: Self Assessment deadlines are alerts, never actions. digest.actions.open is what earlier reviews asked that is still open; digest.actions.decided is what the owner marked done or not relevant.',
          ]),
      '',
      'How to write it: the owner reads it once a month, often on a phone.',
      '- About 300 words in all across the title, key points and parts. Short sentences, plain British English.',
      '- Whole pounds (£1,240, not £1,239.60), except to name one payment. "about" only rounds a figure you have a source for ("about £1,200" for £1,212.40).',
      '- People by the payment’s person field (digest.people gives their relation), never a bank’s description in capitals.',
      '- None of the app’s own words: not "scheduled", "one-offs line", "not placed", "couldn’t be placed", "accounts the app doesn’t know" (say "an account not in the app", or name it), "oldValuation", "completeData".',
      '- Never say a thing twice: key points give the takeaways; the parts add the why and the detail without repeating them.',
      '',
      'Write review:',
      '- title: up to 95 characters, no month name: how the month went and whether that is a problem, with its main driver. Rest it on digest.verdictInputs: never call spending usual when spendingPosition is outside the range or spendingVsMedianPct is above 15 or below −15; never call borrowed money saved; if the title mentions worth, say whether it moved by money left over or paid in from outside (worthSplit.saved, worthSplit.fromOutside) or by the market (worthSplit.market), and never let a rise in the market excuse spending. A one-off that is small beside accessibleCash, with comfortable cashCoverMonths and everyday spending typical, is not a problem: say so. Examples: "Spending ran about £900 over typical on a laptop, easily covered; savings still grew £1,140", "A quiet month: £610 left over and £400 into the ISA".',
      '- keyPoints: 2 or 3, most important first, up to 30 words each, each with its evidence. What is new or changed beats what is usual; a quiet month needs only 2.',
      '- sections, in this order, with the headings in brackets: always "month"; any other only when it has something to say; each a few short lines ("- "):',
      MONTH_REVIEW_SHAPE,
      `- caveats: up to 3 limits on what the data lets you say that change a conclusion and that no earlier review raised (digest.previousReview.caveats, digest.earlierReviews[].caveats). Never a gap the app already shows (a value from another date, a missing day)${catchUp ? '' : ', never one in asOfToday.alertsShown'}, never a fix a proposal could make. None is best.`,
      '- confidence, and evidence for the review as a whole.',
      '',
      ...(catchUp
        ? ['actions: []. dropActions: []. This is a record of the month.']
        : [
            'actions: 0 to 3 things the owner should do now that the Overview’s alerts do not already ask (asOfToday.alertsShown): judgements only you can make from the data, such as a subscription worth questioning, cash idle beside a better rate, pay or a tax code that looks wrong, an allowance with headroom and the days left. 0 is right for a quiet month. Each:',
            '   - key: up to 80 characters, lower case with hyphens: acct-<account id>-…, job-<employmentId>-…, cat-<category id>-… (a real category id, not "uncategorised"), payee-<payee in words>-…, tax-<yyyy-yy>-…, or plan-… for anything else. Reuse the exact key of an open action you ask again.',
            '   - what (up to 12 words, starting with a verb); why (one sentence, with the figure that shows it); by (YYYY-MM-DD only for a real deadline, never before today; null if none); where (the page to do it on); kind (money, tax, or data: data only for something wrong in the data that a proposal cannot fix); evidence.',
            '   - Never one that repeats an alert in asOfToday.alertsShown, and never one the owner decided (digest.actions.decided), under any key.',
            'dropActions: every key in digest.actions.open that you do not ask again, with why it no longer applies or is no longer worth asking ("No gym payment since August"). Every open action is either asked again or dropped, never both. One overdue: drop it if the chance has passed, or ask it again with a new date (or null) if it still matters. One stale: drop it unless this month gives a reason to keep asking.',
          ]),
      'watch: up to 2 lines for next month’s review to check, each about the owner’s money or a decision, measurable from the app’s figures, and saying why it matters ("Whether eating out comes back under its £150 median: it has been above it three months running"). Never something routine with a clean record: a card in digest.cards with payments most months, no interest in 12 months and no promotional rate in digest.terms is paid in full, so do not watch it. Never how the app files or counts something. A line earlier reviews watched that did not happen twice becomes a judgement in "typical", not a line here.',
      'followUp: for each line in digest.previousReview.watch, "happened" if this month’s figures show it did, "not-happened" if they show it did not, "unclear" if they cannot tell, with a short note citing the figure.',
      'proposals: when you find data that is wrong, propose the fix for the owner to apply or dismiss (up to 3 proposals, each one subject): set_category (transaction id and category id from digest.categories or one the month uses) when a payment is clearly filed wrong; add_rule (a payee or description match and a category) when a payee keeps coming and is filed the same way by hand; set_note to record what a payment was. Each change says why, from the data. Only what the data clearly shows; never a payment with a person (the owner decides those). None is fine.',
      ...(catchUp
        ? ['insights: [].']
        : [
            'insights: up to 3 notes for other pages (spending, tax, investments, projections, accounts), never the overview, only where the data supports them and neither the review nor an action says it already: a habit or payee trend worth knowing rather than acting on (digest.payeesYear); investments (total charges, growth, retirement progress); how the month bears on the owner’s plans (digest.ownerContext); pay, HMRC, account terms, agreements, pensions, companies, budgets and goals. Set subject.month to the month for each.',
          ]),
      '',
      'figures: every £ figure you write anywhere in your answer, once each, with where it is from: figure, as you wrote it ("£1,240", "about £900"); and either path, its place in digest.json ("focus.spending.total", "focus.categories.top[groceries].amount", "history[2026-01].spending", "derived.spendingVsMedian": name an entry of a list by its id, month or name in square brackets), or txId, the id of the payment it is; the other null. The app looks each one up, and shows the owner any it cannot trace as unchecked.',
      'Quote figures as the digest or a payment gives them. Never add up, take away, average, multiply or project a figure yourself, with "about" or without: digest.derived has the differences and sums the app worked out (against the median, the month before and the same month a year before, by category too, and the year). When no figure says it, say it in words. An earlier review’s words are not a source.',
    ].join('\n');
  },
  async check(ctx, raw) {
    const out = MonthReviewOut.parse(raw);
    return [...uncheckedFigures(out, await knownFigures(ctx.scratch)), ...actionProblems(ctx.store, out, await actionsSeen(ctx.store, ctx.scratch, String(ctx.params.month)))];
  },
  recheck(problems, previous) {
    const figures = problems.filter((p) => !p.startsWith('action: '));
    const actions = problems.filter((p) => p.startsWith('action: ')).map((p) => p.slice('action: '.length));
    return [
      ...(figures.length
        ? [
            `These figures in your answer could not be traced: ${figures.join(', ')}. One on its own is nowhere in digest.json or transactions.jsonl: look the right figure up, or say it in words without a figure. "no source given": add it to figures with its path or txId. "its source differs": the path or txId you gave holds another amount. "the other way round": its source has the opposite sign. Do not look for a place that happens to hold the same amount: the source must be what the sentence is about.`,
          ]
        : []),
      ...(actions.length ? [`Your actions break these rules: ${actions.join('; ')}.`] : []),
      'Then give the whole answer again, corrected. Your answer was:',
      JSON.stringify(previous),
    ].join('\n');
  },
  async apply({ store, analytics, params, proposals, scratch }, raw, provenance, unresolved = []) {
    const out = MonthReviewOut.parse(raw);
    const month = String(params.month);
    const catchUp = writtenLater({ store, analytics, params });
    const period = { from: `${month}-01`, to: endOfMonth(`${month}-01`) };
    const resolve = evidenceResolver(store);
    const unchecked = unresolved.filter((u) => !u.startsWith('action: '));

    // The review first: nothing else is written unless it can be.
    const r = out.review;
    const keyPoints = r.keyPoints
      .map((k) => ({ text: k.text.trim().slice(0, 400), evidence: resolve(k.evidence).slice(0, 6) }))
      .filter((k) => k.text)
      .map((k) => ({ text: k.text, ...(k.evidence.length ? { evidence: k.evidence } : {}) }));
    const sections = r.sections.filter((x) => x.body.trim()).map((x) => ({ id: x.id, heading: x.heading.trim().slice(0, 80) || x.id, body: x.body.trim().slice(0, 2500) }));
    const evidence = [...resolve(r.evidence), ...keyPoints.flatMap((k) => k.evidence ?? [])].slice(0, 40);
    // A quiet month may have no parts: its key points are its text.
    const body = (sections.length ? sections.map((x) => `${x.heading}\n${x.body}`).join('\n\n') : keyPoints.map((k) => k.text).join('\n')).slice(0, 4000);
    if (!evidence.length || !r.title.trim() || !body) return { summary: 'Nothing kept: the review had no title, text or evidence' };

    // Fixes it found, as proposals the owner applies or dismisses; a change that does not fit the data is left out.
    const made: string[] = [];
    if (proposals) {
      for (const p of out.proposals) {
        let changes = p.changes.flatMap((c, i): ProposalInput['changes'] => {
          const why = c.why.trim().slice(0, 1000);
          const key = `c${i + 1}`;
          if (!why) return [];
          if (c.kind === 'set_category' && c.transaction && c.category) return [{ key, kind: 'set_category', why, transaction: c.transaction, category: c.category }];
          if (c.kind === 'set_note' && c.transaction && c.note) return [{ key, kind: 'set_note', why, transaction: c.transaction, note: c.note.slice(0, 500) }];
          if (c.kind === 'add_rule' && c.rule && c.category) return [{ key, kind: 'add_rule', why, rule: { ...(c.rule.name ? { name: c.rule.name.slice(0, 120) } : {}), match: { field: c.rule.field, op: c.rule.op, value: c.rule.value, caseSensitive: false, ...(c.rule.direction ? { direction: c.rule.direction } : {}) }, category: c.category } }];
          return [];
        });
        for (let attempt = 0; attempt < 2 && changes.length; attempt++) {
          try {
            const view = await proposals.create({ title: p.title.slice(0, 160), summary: p.summary.slice(0, 4000) || p.title, changes }, provenance);
            made.push(view.proposal.id);
            break;
          } catch (err) {
            const bad = new Set(err instanceof ProposalProblems ? err.problems.map((x) => x.key) : []);
            if (!bad.size) break;
            changes = changes.filter((c) => !bad.has(c.key!));
          }
        }
      }
    }

    // What it asks of you, for the latest month only: what still breaks a rule after the second answer is left out.
    let asked: string[] = [];
    if (!catchUp) {
      const seen = await actionsSeen(store, scratch, month);
      const openBy = new Map(seen.open.map((o) => [o.key, o.by]));
      const used = new Set<string>();
      const actions = out.actions
        .filter((a) => ACTION_KEY.test(a.key) && a.key.length <= 80 && keyNamesRecord(store, a.key) && !seen.decided.includes(a.key) && !used.has(a.key) && used.add(a.key))
        .filter((a) => !repeatsSaAlert(seen, `${a.key} ${a.what}`))
        .map((a) => ({
          key: a.key,
          what: a.what.trim().slice(0, 160),
          why: a.why.trim().slice(0, 300),
          kind: a.kind,
          ...(a.by && isISODate(a.by) && (a.by >= seen.writtenOn || openBy.get(a.key) === a.by) ? { by: a.by } : {}),
          ...(a.where ? { where: a.where } : {}),
          evidence: resolve(a.evidence).slice(0, 6),
        }))
        .filter((a) => a.what && a.why);
      const keys = new Set(actions.map((a) => a.key));
      const drops = out.dropActions.filter((d) => openBy.has(d.key) && !keys.has(d.key) && d.reason.trim()).map((d) => ({ key: d.key, reason: d.reason.trim() }));
      const result = await applyReviewActions(store, month, { actions, drops }, provenance);
      asked = result.written;
    }

    const watch = out.watch.map((w) => w.trim().slice(0, 300)).filter(Boolean).slice(0, 3);
    const followUp = out.followUp
      .filter((f) => f.watch.trim())
      .slice(0, 6)
      .map((f) => ({ watch: f.watch.trim().slice(0, 300), outcome: f.outcome, ...(f.note?.trim() ? { note: f.note.trim().slice(0, 500) } : {}) }));
    const caveats = r.caveats.map((c) => c.trim().slice(0, 300)).filter(Boolean).slice(0, 4);
    const records: RecordInput[] = [
      {
        type: 'insight',
        record: {
          kind: 'month-review',
          pages: ['overview'],
          subject: { month },
          title: r.title.trim().slice(0, 160),
          body,
          evidence,
          confidence: r.confidence,
          period,
          expiresOn: addDays(today(), 45),
          ...(keyPoints.length ? { keyPoints } : {}),
          ...(sections.length ? { sections } : {}),
          ...(caveats.length ? { caveats } : {}),
          ...(watch.length ? { watch } : {}),
          ...(followUp.length ? { followUp } : {}),
          ...(unchecked.length ? { unchecked: unchecked.slice(0, 20).map((u) => u.slice(0, 40)) } : {}),
          ...(made.length ? { proposals: made.slice(0, 5) } : {}),
          ...(asked.length ? { actionKeys: asked.slice(0, 3) } : {}),
        },
      },
    ];
    // Notes for other pages: never the Overview, where the review itself stands.
    const notes = out.insights
      .filter((i) => i.kind !== 'month-review')
      .map((i) => ({ ...i, pages: i.pages.filter((p) => p !== 'overview'), subject: { ...i.subject, month } }))
      .filter((i) => i.pages.length > 0);
    const others = catchUp ? { records: [], dropped: 0 } : toInsightRecords(store, notes, { period });
    records.push(...others.records);
    const dropped = others.dropped;
    // A review of a month replaces every note an earlier review of the same month wrote.
    const result = await applyRecords(store, { provenance, supersede: true, records }, { replaces: (old) => old.subject.month === month && (old.provenance.promptVersion ?? '').startsWith('monthly-review') });
    const parts = [`${records.length} insight(s) for ${month}${catchUp ? ', written later' : ''}`, asked.length ? `${asked.length} action(s)` : '', made.length ? `${made.length} proposal(s)` : '', unchecked.length ? `${unchecked.length} figure(s) not found in the data` : '', dropped ? `${dropped} dropped for missing evidence` : ''].filter(Boolean);
    return { summary: parts.join('; '), result };
  },
};

// ─── interpret-note ──────────────────────────────────────────────────────────────────────────────

const NoteOut = z.object({
  reply: z.string(),
  proposals: z.array(
    z.object({
      type: z.enum(['context', 'instrument']),
      explanation: z.string(),
      context: z
        .object({
          kind: z.enum(CONTEXT_KINDS),
          statement: z.string(),
          detail: z.object({
            accountId: z.string().nullable(),
            instrumentId: z.string().nullable(),
            event: z.string().nullable(),
            amount: Nr,
            annualAmount: Nr,
            rate: Nr,
            date: z.string().nullable(),
            from: z.string().nullable(),
            to: z.string().nullable(),
            accountIds: z.array(z.string()),
          }),
        })
        .nullable(),
      instrument: z.object({ name: z.string(), isin: z.string().nullable(), ticker: z.string().nullable(), type: z.enum(INSTRUMENT_TYPES).nullable(), manager: z.string().nullable() }).nullable(),
    }),
  ),
});

const interpretNote: JobKindDef = {
  kind: 'interpret-note',
  promptVersion: 'interpret-note-1',
  privacy: 'personal',
  tools: [],
  label: () => 'Understand what you told the app',
  systemPrompt: `You turn what the owner of a private UK personal-finance app tells it, in plain words, into structured records for them to confirm.
- Record only what they said. Do not add assumptions, advice or anything they did not state.
- One record per distinct fact or plan. Kinds: holding (an investment they hold, and where), plan (something they intend to do, with a date), goal (a target amount or state), preference (how they want to be treated or what they care about), income (pay, bonuses, pensions), household (people and dependants), property (homes and their values), fact (anything else about their finances).
- statement: one plain sentence in the second person ("You plan to buy a house in 2028 for about £400,000").
- detail: link to their accounts and instruments by the ids listed (never invent ids); money in pounds; dates YYYY-MM-DD (when only a year or month is given, use its last day and say so in the explanation).
- An investment they name that is not in the instruments list becomes an instrument proposal too (name as they said it, ISIN or ticker only if they gave it).
- reply: one short sentence back to them saying what you understood.`,
  output: NoteOut,
  prepare({ store, params }) {
    const note = store.notes.find((n) => n.id === params.noteId);
    if (!note) throw new Error(`Unknown note ${String(params.noteId)}`);
    return [
      `Today is ${today()}. The owner wrote:`,
      '"""',
      note.text,
      '"""',
      '',
      'Their accounts (id: name, type, provider):',
      ...store.accounts.filter((a) => a.status === 'open').map((a) => `- ${a.id}: ${a.name}, ${a.type}${a.institutionId ? `, ${store.institution(a.institutionId)?.name ?? a.institutionId}` : ''}`),
      '',
      'Instruments already known (id: name, ISIN):',
      ...(store.instruments.length ? store.instruments.map((i) => `- ${i.id}: ${i.name}${i.isin ? `, ${i.isin}` : ''}`) : ['- none']),
      '',
      'Context already recorded (do not duplicate):',
      ...(store.context.filter((c) => c.status === 'active').map((c) => `- ${c.kind}: ${c.statement}`) || []),
    ].join('\n');
  },
  async apply({ store, params }, raw, provenance) {
    const out = NoteOut.parse(raw);
    const note = store.notes.find((n) => n.id === params.noteId)!;
    const accounts = new Set(store.accounts.map((a) => a.id));
    const instruments = new Set(store.instruments.map((i) => i.id));
    const proposals: Note['proposals'] = [];
    out.proposals.forEach((p, i) => {
      if (p.type === 'context' && p.context) {
        const d = p.context.detail;
        const detail: Record<string, unknown> = {};
        if (d.accountId && accounts.has(d.accountId)) detail.accountId = d.accountId;
        if (d.instrumentId && instruments.has(d.instrumentId)) detail.instrumentId = d.instrumentId;
        if (d.event) detail.event = d.event.slice(0, 40);
        for (const k of ['amount', 'annualAmount'] as const) {
          const v = d[k];
          if (v !== null) detail[k] = Math.round(v * 100) / 100;
        }
        if (d.rate !== null && Math.abs(d.rate) <= 1) detail.rate = d.rate;
        for (const k of ['date', 'from', 'to'] as const) if (isDate(d[k])) detail[k] = d[k];
        const ids = d.accountIds.filter((x) => accounts.has(x));
        if (ids.length) detail.accountIds = ids;
        proposals.push({ key: `p${i}`, type: 'context', record: { kind: p.context.kind, statement: p.context.statement.slice(0, 1000), detail }, explanation: p.explanation.slice(0, 500) });
      } else if (p.type === 'instrument' && p.instrument) {
        const isin = p.instrument.isin?.toUpperCase();
        proposals.push({
          key: `p${i}`,
          type: 'instrument',
          record: { name: p.instrument.name.slice(0, 200), aliases: [], ...(isin && /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin) ? { isin } : {}), ...(p.instrument.ticker ? { ticker: p.instrument.ticker.slice(0, 20) } : {}), ...(p.instrument.type ? { type: p.instrument.type } : {}), ...(p.instrument.manager ? { manager: p.instrument.manager } : {}) },
          explanation: p.explanation.slice(0, 500),
        });
      }
    });
    await store.upsertRecords('notes', [{ ...note, status: proposals.length ? 'proposed' : 'applied', proposals, ...(provenance.jobId ? { jobId: provenance.jobId } : {}), updatedAt: nowISO() }], 'note: interpreted');
    return { summary: `${out.reply}${proposals.length ? ` (${proposals.length} to confirm)` : ''}`.slice(0, 500) };
  },
};

// ─── label-imports ───────────────────────────────────────────────────────────────────────────────
// A name for each committed import, to find it by in History. It sees what the import's reading
// and review said the document was (its kind, provider, accounts, dates, employer), never amounts,
// account numbers or references, and has no tools.

/**
 * The imports a `label-imports` job names: those it was given (`importIds`), or else the latest
 * committed, that have no name yet. A name is never replaced, Claude's or yours: an import named
 * again has had its name taken away first.
 */
export function importsToLabel(store: Store, params: Record<string, unknown>): string[] {
  const asked = Array.isArray(params.importIds) ? new Set(params.importIds.map(String)) : undefined;
  return store.imports
    .filter((i) => i.committedAt && !i.label && (!asked || asked.has(i.id)))
    .sort((a, b) => (b.committedAt ?? '').localeCompare(a.committedAt ?? ''))
    .slice(0, LABEL_BATCH)
    .map((i) => i.id);
}

/**
 * What the job is told about one import: what it is, never what it says in figures. It is known by
 * `ref`, its place in the list (1, 2, 3…), which is easier to give back without a slip than an id.
 */
export function labelFacts(store: Store, r: ImportRecord, ref: number): Record<string, unknown> {
  const d = r.draft;
  const accounts = (d?.sections ?? [])
    .filter((s) => s.target.mode !== 'skip')
    .map((s) => {
      const id = r.result?.sections?.find((x) => x.key === s.key)?.accountId ?? (s.target.mode === 'existing' ? s.target.accountId : s.target.mode === 'new' ? s.target.account.id : undefined);
      const account = id ? store.account(id) : undefined;
      const dates = s.transactions.map((t) => t.date).sort();
      const from = s.periodStart ?? dates[0];
      const to = s.periodEnd ?? dates[dates.length - 1] ?? s.balanceDate;
      return {
        name: account?.name ?? s.detected.accountName ?? null,
        type: account?.type ?? s.detected.accountType ?? null,
        provider: (account?.institutionId ? store.institution(account.institutionId)?.name : undefined) ?? s.detected.institutionName ?? null,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(s.transactions.length ? { rows: s.transactions.length } : {}),
        ...(s.holdings?.length ? { holdings: s.holdings.length } : {}),
      };
    });
  const unique = <T>(list: T[]) => [...new Set(list.map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x) as T);
  const figures = unique((d?.figures ?? []).map((f) => ({ kind: f.kind, ...(f.taxYear ? { taxYear: f.taxYear } : {}), ...(f.payer ? { payer: f.payer } : {}), ...(f.periodEnd ? { periodEnd: f.periodEnd } : {}) }))).slice(0, 8);
  const payslips = (d?.payslips ?? []).slice(0, 4).map((p) => ({ employer: p.record.employer, payDate: p.record.payDate, ...(p.record.periodLabel ? { period: p.record.periodLabel } : {}) }));
  const hmrc = [...new Set((d?.hmrc ?? []).map((h) => h.record.type))];
  const employers = [...new Set((d?.jobs ?? []).map((j) => j.employer))];
  return {
    ref,
    fileName: r.document.fileName,
    fileType: r.document.mediaType,
    uploadedOn: r.createdAt.slice(0, 10),
    ...(r.document.capturedOn ? { capturedOn: r.document.capturedOn } : {}),
    ...(d ? { documentType: d.documentType } : {}),
    ...(d?.institutionName ? { provider: d.institutionName } : {}),
    ...(d?.documentDate ? { documentDate: d.documentDate } : {}),
    ...(accounts.length ? { accounts } : {}),
    ...(figures.length ? { figures } : {}),
    ...(payslips.length ? { payslips } : {}),
    ...(hmrc.length ? { hmrcRecords: hmrc } : {}),
    ...(employers.length ? { employers } : {}),
    ...(r.result?.nothingNew ? { filedWithNothingNew: true } : {}),
  };
}

/** A name as kept: one line, no wrapping quotes, at most 120 characters. */
export function cleanLabel(text: string): string | undefined {
  const t = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '')
    .trim();
  return t.length >= 3 && t.length <= 120 ? t : undefined;
}

const LabelsOut = z.object({ labels: z.array(z.object({ ref: z.number().int(), label: z.string() })).max(LABEL_BATCH) });
/** The imports a run showed Claude, in ref order, kept in its scratch directory until it ends. */
const SHOWN_FILE = 'imports.json';

const labelImports: JobKindDef = {
  kind: 'label-imports',
  promptVersion: 'label-imports-2',
  privacy: 'personal',
  tools: [],
  label: ({ params }) => (Array.isArray(params.importIds) ? `Name ${params.importIds.length === 1 ? 'an import' : `${params.importIds.length} imports`}` : 'Name imports that have no name'),
  systemPrompt: `You name the documents imported into a private UK personal-finance app, so the owner can find each one again in a list of hundreds. You are given what the app read from each document (its kind, provider, accounts, dates), not the document itself.
- One name per import, at most 70 characters, sentence case, in British English: what the document is, whose it is (provider or employer) and when.
- Lead with the provider or employer, then the document, then its date or period: "Monzo current account statement, Sep 2026", "Vanguard ISA holdings screenshot, 14 Mar 2026", "P60 from Example Ltd, 2025/26", "Example Ltd payslip, 31 Aug 2026", "HMRC tax code notice, 2026/27".
- Dates: a whole month as "Sep 2026"; a range as "12 Aug – 11 Sep 2026" (or "Aug – Sep 2026" when it runs month to month); one day as "14 Mar 2026"; a tax year as "2025/26". Prefer the period the document covers over the day it was uploaded; use the capture date for a screenshot.
- Name the account the way the facts do ("current account", "credit card", "cash ISA", or its own name when that tells it apart). Several accounts: name the provider and say "statements" or the accounts in brief.
- Use only the facts given. Never include amounts, balances, account or card numbers, references or people's names. When little is known, say what kind of file it is and its date.
- Imports that are different documents get different names: include what tells them apart.
- Return one name for every import you were given, by its ref.`,
  output: LabelsOut,
  async prepare({ store, params, scratch }) {
    const shown: string[] = [];
    const facts: Record<string, unknown>[] = [];
    for (const id of importsToLabel(store, params)) {
      const r = await store.readImport(id);
      if (!r) continue;
      shown.push(id);
      facts.push(labelFacts(store, r, shown.length));
    }
    // A run queued after imports were committed finds them named already when another got there first.
    if (!shown.length) throw new NothingToDo('Nothing to name: every import it was asked about has a name');
    // The names are kept for exactly these, whatever is committed while Claude is at it.
    await writeFile(path.join(scratch, SHOWN_FILE), JSON.stringify(shown));
    return [`Today is ${today()}. Name these ${facts.length} imports:`, '', ...facts.map((f) => JSON.stringify(f))].join('\n');
  },
  async apply({ store, scratch }, raw, provenance) {
    const out = LabelsOut.parse(raw);
    const shown = z.array(z.string()).parse(JSON.parse(await readFile(path.join(scratch, SHOWN_FILE), 'utf8')));
    const waiting = new Set(shown);
    let named = 0;
    let skipped = 0;
    for (const l of out.labels) {
      const id = shown[l.ref - 1];
      const text = cleanLabel(l.label);
      const r = id && waiting.has(id) ? await store.readImport(id) : undefined;
      // A ref it was not given (or gave twice), or a name that is no name.
      if (!text || !r) {
        skipped++;
        continue;
      }
      waiting.delete(r.id);
      // A name you gave meanwhile is kept.
      if (r.label) {
        skipped++;
        continue;
      }
      await store.saveImport({ ...r, label: { text, provenance, at: nowISO() } }, `import: ${r.id} named by the agent`);
      named++;
    }
    return { summary: `Named ${named} import${named === 1 ? '' : 's'}${skipped ? `; ${skipped} name${skipped === 1 ? '' : 's'} not kept` : ''}${waiting.size ? `; ${waiting.size} not named` : ''}` };
  },
};

export const JOB_DEFS: Record<JobKind, JobKindDef> = {
  'research-instrument': researchInstrument,
  'research-provider': researchProvider,
  'refresh-assumptions': refreshAssumptions,
  'insights-after-import': insightsAfterImport,
  'monthly-review': monthlyReview,
  'interpret-note': interpretNote,
  'label-imports': labelImports,
};

/** The JSON Schema handed to --json-schema for a job's output. */
export function outputJsonSchema(def: JobKindDef): Record<string, unknown> {
  const { $schema: _s, ...rest } = z.toJSONSchema(def.output, { target: 'draft-2020-12', io: 'output' }) as Record<string, unknown>;
  return rest;
}

export type { Research };
