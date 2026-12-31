// What a director's salary and dividend come to in tax (docs/FORMULAS.md §22, "Salary and dividends"):
// arithmetic on the figures typed here and nothing else. It starts empty, reads no record of yours or the
// company's, and keeps nothing: the figures go only to this app's own server, which works them out.

import { useMemo, useState, type ReactNode } from 'react';
import type { SalaryDividendModel, SalaryDividendRow } from '../../shared/api';
import { today } from '../../shared/dates';
import type { SalaryDividendInput } from '../../shared/schema';
import { EMPLOYER_NI_RULES, EMPLOYER_NI_THROUGH, employerNiFor, taxYear, taxYearOf } from '../../shared/uk';
import { useApi } from '../lib/api';
import { plainRefusal } from '../lib/errors';
import { cn } from '../lib/format';
import { usePrefs } from '../lib/prefs';
import { PrivateText, PublicFigure } from './Private';
import { Badge, Button, Callout, Card, Checkbox, EmptyState, Field, Loading, Money, NumberInput, Select, Stat, tableClasses, TableScroll, useDebounced } from './ui';

export const SALARY_MODEL_BANNER = 'Uses only the figures you type here — never reads your personal records. Arithmetic on tax rules, not financial or tax advice.';

const FIRST_YEAR = EMPLOYER_NI_RULES[0]!.from;
const YEARS = Array.from({ length: EMPLOYER_NI_THROUGH - FIRST_YEAR + 1 }, (_, i) => taxYear(FIRST_YEAR + i));
const LOANS: Record<NonNullable<SalaryDividendInput['studentLoanPlan']>, string> = { plan1: 'Plan 1', plan2: 'Plan 2', plan4: 'Plan 4 (Scotland)', plan5: 'Plan 5', postgraduate: 'Postgraduate loan' };

interface Typed {
  taxYear: string;
  profit: number | undefined;
  salary: number | undefined;
  dividend: number | undefined;
  other: number | undefined;
  pension: number | undefined;
  associated: number | undefined;
  loan: SalaryDividendInput['studentLoanPlan'] | '';
  scottish: boolean;
  allowance: boolean;
}

/** Each field as the page calls it, by the name the API has for it. */
const FIELDS = {
  companyProfitBeforeSalary: 'Company profit before salary',
  directorSalary: 'Director’s salary',
  otherPersonalIncome: 'Other personal income',
  dividendDrawn: 'Dividend drawn',
  employerPensionContribution: 'Employer pension',
  associatedCompanies: 'Associated companies',
  taxYear: 'Tax year',
  studentLoanPlan: 'Student loan',
};
/** The most the model takes for an amount, in pounds. */
const MOST = 100_000_000;
const MOST_ASSOCIATED = 99;
type NumberField = 'profit' | 'salary' | 'dividend' | 'other' | 'pension' | 'associated';

/** What cannot be worked out as typed, in words, by its field: nothing is asked of the server until there is none. */
export function typedProblems(t: Pick<Typed, NumberField>): Partial<Record<NumberField, string>> {
  const out: Partial<Record<NumberField, string>> = {};
  for (const k of ['profit', 'salary', 'dividend', 'other', 'pension'] as const) {
    const v = t[k];
    if (v !== undefined && (v < 0 || v > MOST)) out[k] = `An amount from £0 to £${MOST.toLocaleString('en-GB')}.`;
  }
  if (t.associated !== undefined && !(Number.isInteger(t.associated) && t.associated >= 0 && t.associated <= MOST_ASSOCIATED)) out.associated = `A whole number from 0 to ${MOST_ASSOCIATED}.`;
  return out;
}

/** What is typed as the API takes it; undefined until there is a profit to work from, and while anything typed is out of range. */
export function modelInput(t: Typed): SalaryDividendInput | undefined {
  if (!t.profit || Object.keys(typedProblems(t)).length) return undefined;
  const pounds = (v: number | undefined) => Math.round((v ?? 0) * 100) / 100;
  return {
    companyProfitBeforeSalary: pounds(t.profit),
    taxYear: t.taxYear,
    directorSalary: pounds(t.salary),
    ...(t.dividend !== undefined ? { dividendDrawn: pounds(t.dividend) } : {}),
    otherPersonalIncome: pounds(t.other),
    scottish: t.scottish,
    ...(t.loan ? { studentLoanPlan: t.loan } : {}),
    employmentAllowanceEligible: t.allowance,
    employerPensionContribution: pounds(t.pension),
    associatedCompanies: t.associated ?? 0,
  };
}

/**
 * The salary that keeps the most of the profit out of tax and loan repayments: the largest take-home with
 * what is left in the company, which is the same money when all of it is drawn. None when every one makes a loss.
 */
export function bestRow(rows: readonly SalaryDividendRow[]): SalaryDividendRow | undefined {
  const kept = (r: SalaryDividendRow) => Math.round((r.takeHome + r.retained) * 100);
  return rows.filter((r) => !r.loss).reduce<SalaryDividendRow | undefined>((best, r) => (!best || kept(r) > kept(best) ? r : best), undefined);
}

const Percent = ({ value }: { value: number }) => <span className="sensitive tabular-nums">{value.toFixed(1)}%</span>;

/** `typed`: a salary was given, so its column is called yours. */
export function SalaryResults({ m, typed }: { m: SalaryDividendModel; typed: boolean }) {
  const { privacy } = usePrefs();
  const best = bestRow(m.comparison);
  const rows = m.comparison;
  const any = (f: (r: SalaryDividendRow) => number) => rows.some((r) => f(r) !== 0);
  const pounds = (f: (r: SalaryDividendRow) => number) => (r: SalaryDividendRow) => <Money value={f(r)} />;
  const entries: { label: string; cell: (r: SalaryDividendRow) => ReactNode; strong?: boolean; sub?: boolean }[] = [
    { label: 'Salary', cell: pounds((r) => r.salary) },
    { label: 'Employer’s National Insurance', cell: pounds((r) => r.employerNi) },
    ...(any((r) => r.employmentAllowance) ? [{ label: 'less Employment Allowance', cell: (r: SalaryDividendRow) => <Money value={-r.employmentAllowance} />, sub: true }] : []),
    ...(any((r) => r.employerPension) ? [{ label: 'Employer pension contribution', cell: pounds((r) => r.employerPension) }] : []),
    { label: 'Corporation Tax', cell: pounds((r) => r.corporationTax) },
    {
      label: 'Dividend',
      cell: (r) => (
        <>
          <Money value={r.dividend} />
          {r.dividendCapped && <div className="text-xs text-ink-3">all there is</div>}
        </>
      ),
    },
    { label: 'Employee’s National Insurance', cell: pounds((r) => r.employeeNi) },
    { label: 'Income tax', cell: pounds((r) => r.incomeTax) },
    { label: 'of which on dividends', cell: pounds((r) => r.dividendTax), sub: true },
    ...(any((r) => r.studentLoan) ? [{ label: 'Student loan repaid', cell: pounds((r) => r.studentLoan) }] : []),
    { label: 'Total tax', cell: pounds((r) => r.totalTax), strong: true },
    { label: 'Net take-home', cell: pounds((r) => r.takeHome), strong: true },
    ...(any((r) => r.retained) ? [{ label: 'Left in the company', cell: pounds((r) => r.retained) }] : []),
    { label: 'Effective rate', cell: (r) => <Percent value={r.effectiveRate} /> },
  ];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {best ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat surface="subtle" label="Salary that keeps the most" value={<Money value={best.salary} decimals={0} />} sub="of those compared below" />
          <Stat surface="subtle" label="Net take-home with it" value={<Money value={best.takeHome} decimals={0} />} />
          <Stat surface="subtle" label="Total tax with it" value={<Money value={best.totalTax} decimals={0} />} />
          <Stat surface="subtle" label="Effective rate" value={<Percent value={best.effectiveRate} />} sub="of the profit before salary" />
        </div>
      ) : (
        <Callout tone="warn">Every salary here is more than the profit covers, so the company makes a loss and there is nothing for a dividend.</Callout>
      )}
      <div className="flex flex-col gap-3 sm:hidden">
        {rows.map((r, i) => (
          <div key={i} className="rounded-lg border border-line bg-panel p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-medium text-ink">{r.yours && typed ? 'Your salary' : r.label.split(':')[0]}</div>
              {!privacy && r === best && <Badge tone="good">Keeps the most</Badge>}
            </div>
            <dl className="divide-y divide-line text-[13px]">
              {entries.map((e) => (
                <div key={e.label} className={cn('flex items-baseline justify-between gap-3 py-1.5', e.strong && 'font-medium text-ink', e.sub && 'pl-3 text-ink-3')}>
                  <dt className="min-w-0">{e.label}</dt>
                  <dd className="shrink-0 text-right tabular-nums">{e.cell(r)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>
      <div className="hidden sm:block">
        <TableScroll label="Salaries compared">
          <table className={tableClasses.table} aria-label="Salaries compared">
            <thead>
              <tr>
                <th className={tableClasses.th}>
                  <span className="sr-only">Figure</span>
                </th>
                {rows.map((r, i) => (
                  <th key={i} scope="col" className={cn(tableClasses.th, 'min-w-28 text-right align-bottom whitespace-normal')}>
                    {r.yours && typed ? 'Your salary' : r.label.split(':')[0]}
                    {/* Which one is best is worked out from the figures typed: with those hidden, so is this. */}
                    {!privacy && r === best && (
                      <div className="mt-1">
                        <Badge tone="good">Keeps the most</Badge>
                      </div>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.label} className={cn(e.strong && 'bg-panel-2 font-medium')}>
                  <th scope="row" className={cn(tableClasses.td, 'min-w-36 text-left', e.strong ? 'font-medium' : 'font-normal', e.sub && 'pl-6 text-ink-3')}>
                    {e.label}
                  </th>
                  {rows.map((r, i) => (
                    <td key={i} className={cn(tableClasses.td, tableClasses.num, e.sub && 'text-ink-3')}>
                      {e.cell(r)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      </div>
      <details>
        <summary className="cursor-pointer text-[13px] font-medium text-ink-2">What it assumes, and leaves out</summary>
        <ul className="mt-2 flex max-w-[75ch] list-disc flex-col gap-1 pl-5 text-[13px] text-ink-2">
          {m.assumptions.map((a) => (
            <li key={a}>
              <PrivateText rules>{a}</PrivateText>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

/** Salary against dividends, on figures typed in. */
export function SalaryModelCard({ companyId }: { companyId: string }) {
  const now = taxYearOf(today());
  const [t, setT] = useState<Typed>({ taxYear: (YEARS.find((y) => y.startYear === now.startYear) ?? YEARS.at(-1)!).label, profit: undefined, salary: undefined, dividend: undefined, other: undefined, pension: undefined, associated: undefined, loan: '', scottish: false, allowance: false });
  const set = (p: Partial<Typed>) => setT((x) => ({ ...x, ...p }));
  // As text: an object made afresh on every draw would never settle.
  const typed = modelInput(t);
  const key = useDebounced(JSON.stringify(typed ?? null), 300);
  const input = useMemo(() => (JSON.parse(key) as SalaryDividendInput | null) ?? undefined, [key]);
  const q = useApi<SalaryDividendModel>(['salary-dividend-model', key], `/company-books/${companyId}/salary-dividend-model`, { enabled: input !== undefined, ...(input ? { body: input as unknown as Record<string, unknown> } : {}) });
  const rules = employerNiFor(YEARS.find((y) => y.label === t.taxYear)!)!;
  const pounds = (n: number) => `£${n.toLocaleString('en-GB')}`;
  const problems = typedProblems(t);
  const field = (k: NumberField, label: string, hint?: string) => (
    <Field label={label} hint={hint} error={problems[k] && <PublicFigure>{problems[k]}</PublicFigure>}>
      <NumberInput value={t[k]} onValue={(v) => set({ [k]: v })} aria-invalid={problems[k] ? true : undefined} className="tabular-nums" />
    </Field>
  );
  return (
    <Card title="Salary or dividend" description="What a director’s salary and a dividend come to in tax, beside the salaries usually compared.">
      <div className="flex flex-col gap-5">
        <Callout tone="neutral">{SALARY_MODEL_BANNER}</Callout>
        <div className="grid gap-x-4 gap-y-3.5 sm:grid-cols-2 lg:grid-cols-4">
          {field('profit', 'Company profit before salary (£)')}
          {field('salary', 'Director’s salary (£)', 'A year. Empty: none.')}
          {field('other', 'Other personal income (£)', 'Pay from another job, or a pension.')}
          <Field label="Tax year">
            <Select value={t.taxYear} onChange={(e) => set({ taxYear: e.target.value })}>
              {YEARS.map((y) => (
                <option key={y.label} value={y.label}>
                  {y.label}
                </option>
              ))}
            </Select>
          </Field>
          {field('dividend', 'Dividend drawn (£)', 'Empty: all that is left after tax.')}
          {field('pension', 'Employer pension (£)', 'Paid by the company, a year.')}
          {field('associated', 'Associated companies', 'Each divides the profits limits further.')}
          <Field label="Student loan">
            <Select value={t.loan} onChange={(e) => set({ loan: e.target.value as Typed['loan'] })}>
              <option value="">None</option>
              {(Object.keys(LOANS) as (keyof typeof LOANS)[]).map((k) => (
                <option key={k} value={k}>
                  {LOANS[k]}
                </option>
              ))}
            </Select>
          </Field>
          <div className="flex flex-col gap-2 sm:col-span-2 lg:col-span-4">
            <Checkbox checked={t.scottish} onChange={(scottish) => set({ scottish })} label="Scottish income tax bands" />
            <div>
              <Checkbox checked={t.allowance} onChange={(allowance) => set({ allowance })} label="The company can claim the Employment Allowance" />
              <p className="mt-0.5 max-w-[75ch] pl-6 text-xs text-ink-3">
                Up to <PublicFigure>{pounds(rules.employmentAllowance)}</PublicFigure> off employer’s National Insurance. A company cannot claim it when its only employee paid above <PublicFigure>{pounds(rules.secondaryThreshold)}</PublicFigure> is its sole director.
              </p>
            </div>
          </div>
        </div>
        {Object.keys(problems).length > 0 ? (
          <p className="border-t border-line pt-4 text-[13px] text-ink-3">Nothing is worked out until what is marked above is put right.</p>
        ) : typed && q.error ? (
          <Callout tone="bad" action={q.error.status >= 400 && q.error.status < 500 ? undefined : <Button size="sm" loading={q.isFetching} onClick={() => void q.refetch()}>Try again</Button>}>
            <PrivateText rules>{plainRefusal(q.error.message, FIELDS)}</PrivateText>
          </Callout>
        ) : !typed ? (
          <div className="border-t border-line pt-4">
            <EmptyState compact title="Type a profit to compare">
              The comparison shows no salary, the salary at which employer’s National Insurance starts, the personal allowance, and yours.
            </EmptyState>
          </div>
        ) : !q.data ? (
          <Loading label="Working it out…" />
        ) : (
          <div className="border-t border-line pt-4">
            <SalaryResults m={q.data} typed={t.salary !== undefined} />
          </div>
        )}
      </div>
    </Card>
  );
}
