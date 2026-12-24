// How a company accounts for VAT (docs/FORMULAS.md §22, "VAT returns", "The Flat Rate Scheme"): the
// scheme from registration and each change since, the Flat Rate Scheme's sector, limited cost test and
// first-year reduction, and the working of a flat rate return. A change that would move a return already
// filed is refused until you say so for each one, which is named here with what it would move.

import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { FiledVatChange, VatFlatRateView } from '../../shared/api';
import { VAT_SCHEME_LABELS } from '../../shared/company-books';
import { addDays, formatDate, formatSpan } from '../../shared/dates';
import { ledgerName } from '../../shared/ledger';
import type { VatScheme, VatSchemeChange } from '../../shared/schema';
import { ruleOn, VAT_FLAT_RATE_RULES } from '../../shared/uk';
import { api, useApi, useApiMutation } from '../lib/api';
import { cn } from '../lib/format';
import { Pence, Pounds } from './CompanyMoney';
import { PrivateText, PublicFigure } from './Private';
import { Badge, Button, Callout, Card, Checkbox, ErrorNote, Field, Input, KeyValue, Loading, Money, Select, TableScroll, tableClasses, useToast } from './ui';

/** GET /company-books/:companyId/vat/scheme. */
export interface VatSchemeView {
  registeredFrom: string | null;
  scheme: VatScheme | null;
  schemeHistory: VatSchemeChange[];
  now: VatSchemeChange | null;
  warnings: string[];
  schemes: { id: VatScheme; label: string }[];
  sectors: { id: string; label: string; percent: number }[];
}

/** "Cash accounting", "Flat Rate Scheme". */
export const schemeName = (s: VatScheme): string => VAT_SCHEME_LABELS[s].split(':')[0]!;

/** A scheme as the form holds it: from registration (the first), or from a day. */
export interface SchemeRow {
  from: string;
  scheme: VatScheme;
  sector: string;
  percent: string;
  limitedCost: boolean;
  firstYear: boolean;
  turnover: 'cash' | 'basic';
}
const rowOf = (r: VatSchemeChange): SchemeRow => ({ from: r.effectiveFrom, scheme: r.scheme, sector: r.flatRateSector ?? '', percent: r.flatRatePercent === undefined ? '' : String(r.flatRatePercent), limitedCost: r.limitedCostTrader === true, firstYear: r.firstYearDiscount === true, turnover: r.turnoverMethod ?? 'cash' });

/** The schemes recorded as rows, the first from the day of registration (a change dated that day says more of it, so it is the first). */
export function schemeRowsOf(v: Pick<VatSchemeView, 'registeredFrom' | 'scheme' | 'schemeHistory'>): SchemeRow[] {
  const start = v.registeredFrom!;
  const history = [...v.schemeHistory].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  const first = history.find((r) => r.effectiveFrom === start);
  return [rowOf(first ?? { effectiveFrom: start, scheme: v.scheme! }), ...history.filter((r) => r !== first).map(rowOf)];
}

const changeOf = (r: SchemeRow): VatSchemeChange => ({
  effectiveFrom: r.from,
  scheme: r.scheme,
  ...(r.scheme === 'flat-rate'
    ? {
        ...(r.sector ? { flatRateSector: r.sector } : {}),
        ...(r.percent.trim() && !r.limitedCost ? { flatRatePercent: Number(r.percent) } : {}),
        ...(r.limitedCost ? { limitedCostTrader: true } : {}),
        ...(r.firstYear ? { firstYearDiscount: true } : {}),
        ...(r.turnover === 'basic' ? { turnoverMethod: 'basic' as const } : {}),
      }
    : {}),
});

/** The rows as the API takes them. A flat rate from registration needs its sector, so it is in the history too, dated that day. */
export function schemeBody(rows: SchemeRow[]): { scheme: VatScheme; schemeHistory: VatSchemeChange[] } {
  const [first, ...rest] = rows;
  return { scheme: first!.scheme, schemeHistory: [...(first!.scheme === 'flat-rate' ? [first!] : []), ...rest].map(changeOf) };
}

/** What a scheme says of itself, in a line: "Flat Rate Scheme, Pottery (12.5%), first-year reduction". */
function rowWords(r: SchemeRow, sectors: VatSchemeView['sectors']): string {
  if (r.scheme !== 'flat-rate') return schemeName(r.scheme);
  const sector = sectors.find((s) => s.id === r.sector);
  const limited = ruleOn(VAT_FLAT_RATE_RULES, r.from).limitedCostPercent;
  return [schemeName(r.scheme), sector ? sector.label : '', r.limitedCost ? `limited cost trader, ${limited}%` : r.percent ? `${r.percent}%` : sector ? `${sector.percent}%` : 'no percentage given', r.firstYear ? 'less 1 point in the first year' : '', r.turnover === 'basic' ? 'turnover by invoice date' : 'turnover when paid'].filter(Boolean).join(', ');
}

function FlatRateFields({ r, set, sectors }: { r: SchemeRow; set: (p: Partial<SchemeRow>) => void; sectors: VatSchemeView['sectors'] }) {
  const rules = ruleOn(VAT_FLAT_RATE_RULES, r.from || '9999-12-31');
  const sector = sectors.find((s) => s.id === r.sector);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Trade sector" hint="The one its turnover mostly comes from (VAT Notice 733 para 4.3).">
        <Select value={r.sector} onChange={(e) => set({ sector: e.target.value })}>
          <option value="">Choose a sector…</option>
          {sectors.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label} ({s.percent}%)
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Its own percentage" hint={r.limitedCost ? `A limited cost trader pays ${rules.limitedCostPercent}% whatever its sector.` : 'Only if HMRC gave one that differs from the sector’s.'}>
        <Input inputMode="decimal" className="tabular-nums" value={r.limitedCost ? '' : r.percent} disabled={r.limitedCost} placeholder={r.limitedCost ? String(rules.limitedCostPercent) : sector ? String(sector.percent) : ''} onChange={(e) => set({ percent: e.target.value.replace(/[^\d.]/g, '') })} />
      </Field>
      <Field label="Turnover counted" hint="By payment is the cash based method (section 9); by invoice, the basic one (section 8).">
        <Select value={r.turnover} onChange={(e) => set({ turnover: e.target.value as SchemeRow['turnover'] })}>
          <option value="cash">When paid</option>
          <option value="basic">By invoice date</option>
        </Select>
      </Field>
      <div className="flex flex-col justify-center gap-2">
        <Checkbox checked={r.limitedCost} onChange={(limitedCost) => set({ limitedCost })} label={`Limited cost trader (${rules.limitedCostPercent}%)`} />
        <Checkbox checked={r.firstYear} onChange={(firstYear) => set({ firstYear })} label={`${rules.firstYearPoints} percentage point off in the first year of registration`} />
      </div>
      <p className="max-w-[75ch] text-xs text-ink-3 sm:col-span-2">
        A limited cost trader spends less on relevant goods than {rules.limitedCostTurnoverPercent}% of its turnover, or less than <PublicFigure>£{rules.limitedCostYearly.toLocaleString('en-GB')}</PublicFigure> a year (VAT Notice 733 para 4.4). It is tested again for every return.
      </p>
    </div>
  );
}

/** The returns filed that a change would move, each with what it would become. */
export function FiledPeriodsMoved({ periods }: { periods: FiledVatChange[] }) {
  return (
    <ul className="mt-1.5 flex flex-col gap-1.5">
      {periods.map((p) => (
        <li key={p.periodEnd}>
          <span className="font-medium text-ink">Return to {formatDate(p.periodEnd)}</span>
          {p.gone ? (
            ': would no longer be for one of its VAT periods'
          ) : (
            <>
              {p.scheme && `: ${schemeName(p.scheme.before)} becomes ${schemeName(p.scheme.after)}`}
              {p.boxes && p.boxes.length > 0 && (
                <span className="mt-0.5 flex flex-wrap gap-x-4 gap-y-0.5 text-ink-2">
                  {p.boxes.map((b) => {
                    const Box = b.box <= 5 ? Pence : Pounds;
                    return (
                      <span key={b.box} className="whitespace-nowrap">
                        Box {b.box}: <Box value={b.before} /> → <Box value={b.after} />
                      </span>
                    );
                  })}
                </span>
              )}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

function SchemeForm({ v, companyId, booksUpdatedAt, onClose }: { v: VatSchemeView; companyId: string; booksUpdatedAt: string; onClose: () => void }) {
  const toast = useToast();
  const [rows, setRowsState] = useState<SchemeRow[]>(() => schemeRowsOf(v));
  const save = useApiMutation((confirm: string[] | undefined) => api(`/company-books/${companyId}/vat/scheme`, { method: 'PUT', body: { ...schemeBody(rows), was: booksUpdatedAt, ...(confirm ? { confirmFiledPeriods: confirm } : {}) } }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'VAT scheme saved' });
      onClose();
    },
  });
  // Any edit takes back what was being confirmed: it was asked of another change.
  const setRows = (f: (rows: SchemeRow[]) => SchemeRow[]) => {
    if (save.error) save.reset();
    setRowsState(f);
  };
  const set = (i: number, p: Partial<SchemeRow>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const filed = save.error?.code === 'filed-vat-periods' ? ((save.error.data as { filedPeriods?: FiledVatChange[] }).filedPeriods ?? []) : [];
  const incomplete = rows.some((r) => !r.from || (r.scheme === 'flat-rate' && !r.sector && !r.percent && !r.limitedCost));
  return (
    <div className="flex flex-col gap-4 border-t border-line pt-4">
      <ol className="flex flex-col gap-4">
        {rows.map((r, i) => (
          <li key={i} className={cn('flex flex-col gap-3', i > 0 && 'border-t border-line pt-4')}>
            <div className="flex flex-wrap items-end gap-3">
              {i === 0 ? (
                <div className="flex w-44 flex-col gap-1">
                  <span className="text-[13px] font-medium text-ink-2">From registration</span>
                  <span className="flex h-9 items-center text-sm text-ink tabular-nums">{formatDate(r.from)}</span>
                </div>
              ) : (
                <Field label="From" className="w-44">
                  <Input type="date" value={r.from} min={v.registeredFrom ?? undefined} onChange={(e) => set(i, { from: e.target.value })} />
                </Field>
              )}
              <Field label="Scheme" className="min-w-0 flex-[1_1_16rem] sm:max-w-md">
                <Select value={r.scheme} onChange={(e) => set(i, { scheme: e.target.value as VatScheme })}>
                  {v.schemes.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              </Field>
              {i > 0 && (
                <Button variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                  Remove
                </Button>
              )}
            </div>
            {r.scheme === 'flat-rate' && <FlatRateFields r={r} set={(p) => set(i, p)} sectors={v.sectors} />}
          </li>
        ))}
      </ol>
      <div className="flex flex-col gap-1.5">
        <div>
          <Button size="sm" icon={<Plus className="size-3.5" aria-hidden />} onClick={() => setRows((rs) => [...rs, { from: '', scheme: rs.at(-1)!.scheme === 'cash' ? 'standard' : 'cash', sector: '', percent: '', limitedCost: false, firstYear: false, turnover: 'cash' }])}>
            Add a change of scheme
          </Button>
        </div>
        <p className="max-w-[75ch] text-xs text-ink-3">Each return is worked out by the scheme of its own period, so a change leaves the ones before it as they were. Cash accounting starts and stops with a VAT period (VAT Notice 731 paras 3.1 and 6.1).</p>
      </div>
      {filed.length > 0 ? (
        <Callout tone="warn" title={filed.length === 1 ? 'This would move a return already filed' : `This would move ${filed.length} returns already filed`}>
          What was filed was right under the scheme it was filed by. Go on only to put right a scheme recorded wrongly: the filings themselves are not changed, only what they are compared with.
          <FiledPeriodsMoved periods={filed} />
          <div className="mt-3">
            <Button size="sm" variant="danger" className="h-auto min-h-8 py-1.5 text-left whitespace-normal" loading={save.isPending} onClick={() => save.mutate(filed.map((p) => p.periodEnd))}>
              Save it, and change what {filed.length === 1 ? 'that return is' : 'those returns are'} compared with
            </Button>
          </div>
        </Callout>
      ) : (
        save.error && (
          <Callout tone="bad">
            <PrivateText rules>{save.error.message}</PrivateText>
          </Callout>
        )
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={incomplete || filed.length > 0} loading={save.isPending} onClick={() => save.mutate(undefined)}>
          Save
        </Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </div>
  );
}

/** The schemes the company has used and the one it uses now, with what to look at, and the form to change them. */
export function VatSchemeCard({ companyId, booksUpdatedAt }: { companyId: string; booksUpdatedAt: string }) {
  const q = useApi<VatSchemeView>(['company-vat-scheme', companyId], `/company-books/${companyId}/vat/scheme`);
  const [editing, setEditing] = useState(false);
  if (q.error) return <ErrorNote error={q.error} />;
  const v = q.data;
  if (!v) return <Loading />;
  if (!v.registeredFrom || !v.scheme || !v.now) return null;
  const rows = schemeRowsOf(v);
  return (
    <Card
      title="VAT scheme"
      description={`${schemeName(v.now.scheme)} now. Each return is worked out by the scheme of its own period.`}
      className="no-print"
      actions={
        !editing ? (
          <Button size="sm" icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => setEditing(true)}>
            Change
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        {!editing && (
          <KeyValue
            items={rows.map((r, i) => {
              const next = rows[i + 1];
              return [next ? formatSpan(r.from, addDays(next.from, -1)) : `From ${formatDate(r.from)}`, <span key={r.from}>{rowWords(r, v.sectors)}{r.from === v.now!.effectiveFrom && rows.length > 1 && <Badge tone="accent" className="ml-2">Now</Badge>}</span>];
            })}
          />
        )}
        {v.warnings.map((w) => (
          <Callout key={w} tone="warn">
            <PrivateText rules>{w}</PrivateText>
          </Callout>
        ))}
        {editing && <SchemeForm key={booksUpdatedAt} v={v} companyId={companyId} booksUpdatedAt={booksUpdatedAt} onClose={() => setEditing(false)} />}
      </div>
    </Card>
  );
}

/** A return under the Flat Rate Scheme: its turnover at each percentage, what is outside it, and the tests that decide it. */
export function FlatRateCard({ f }: { f: VatFlatRateView }) {
  return (
    <Card title="The flat rate, worked out" description={`Box 1 is a percentage of turnover, VAT included, counted ${f.turnoverMethod === 'cash' ? 'when paid' : 'by invoice date'}. VAT on purchases is not reclaimed, except on larger capital goods.`} padded={false}>
      {(f.problems.length > 0 || f.warnings.length > 0) && (
        <div className="flex flex-col gap-2 px-5 pb-4">
          {f.problems.map((p) => (
            <Callout key={p} tone="bad">
              {p}
            </Callout>
          ))}
          {f.warnings.map((w) => (
            <Callout key={w} tone="warn">
              <PrivateText rules>{w}</PrivateText>
            </Callout>
          ))}
        </div>
      )}
      <TableScroll label="Flat rate turnover">
        <table className={tableClasses.table} aria-label="Flat rate turnover">
          <thead>
            <tr>
              <th className={tableClasses.th}>Supplies</th>
              <th className={cn(tableClasses.th, tableClasses.num)}>Turnover</th>
              <th className={cn(tableClasses.th, tableClasses.num)}>Percentage</th>
              <th className={cn(tableClasses.th, tableClasses.num)}>VAT</th>
            </tr>
          </thead>
          <tbody>
            {f.segments.map((s) => (
              <tr key={`${s.start}:${s.percent}`}>
                <td className={tableClasses.td}>
                  {formatSpan(s.start, s.end)}
                  <div className="text-xs text-ink-3">
                    {s.from === 'limited-cost' ? 'Limited cost trader' : s.from === 'percent' ? 'The percentage given' : (s.sector ?? 'Its sector')}
                    {s.discount > 0 && `, ${s.basePercent}% less ${s.discount} in the first year`}
                  </div>
                </td>
                <td className={cn(tableClasses.td, tableClasses.num)}>
                  <Pence value={s.turnover} />
                </td>
                <td className={cn(tableClasses.td, tableClasses.num)}>{s.percent}%</td>
                <td className={cn(tableClasses.td, tableClasses.num)}>
                  <Pence value={s.vat} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <div className="px-5 py-4">
        <KeyValue
          items={[
            ['VAT not reclaimed', <Pence key="n" value={f.notReclaimed} />],
            ...(f.outside.vat || f.outside.value ? ([['Outside the scheme', <span key="o"><Pence value={f.outside.vat} /> of VAT on capital goods sold for <Pence value={f.outside.value} /></span>]] as [string, ReactNode][]) : []),
            ...f.capitalGoods.map((c, i): [string, ReactNode] => [i ? '' : 'Capital goods', <span key={`c${i}`}><span className="sensitive">{c.memo}</span>, <Pence value={c.gross} />: VAT {c.reclaimed ? 'reclaimed' : 'not reclaimed'}</span>]),
            ['Income in 12 months', <span key="e"><Pence value={f.exit.income} /> against <PublicFigure>£{f.exit.limit.toLocaleString('en-GB')}</PublicFigure>, over which it must leave the scheme</span>],
            [f.difference < 0 ? 'Cost of the scheme' : 'Gain from the scheme', <Pence key="d" value={Math.abs(f.difference)} />],
          ]}
        />
        {f.journal && !f.journalPosted && (
          <p className="mt-3 max-w-[75ch] text-xs text-ink-3">
            The books hold the VAT charged and paid, which is not what the return declares. A journal on {formatDate(f.journal.date)} would settle it: {f.journal.lines.map((l, i) => (
              <span key={l.ledger}>
                {i > 0 && ', '}
                {l.amount > 0 ? 'debit' : 'credit'} {ledgerName(l.ledger)} <Money value={Math.abs(l.amount)} />
              </span>
            ))}
            . It is never posted by itself: write it on the Books tab.
          </p>
        )}
      </div>
    </Card>
  );
}
