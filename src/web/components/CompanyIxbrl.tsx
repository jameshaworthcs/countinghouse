// The approval a period's accounts will state, and the two iXBRL files made from them (docs/FORMULAS.md
// §22, "The iXBRL file"): the micro-entity accounts Companies House takes from software, and the same
// with the profit and loss account, which HMRC takes beside a CT600. What stops each is said in words.
// Both are made on this machine and saved to yours: nothing is sent to either.

import { Download } from 'lucide-react';
import { useId, useState } from 'react';
import type { CompanyFilingResponse, IxbrlReadiness } from '../../shared/api';
import { formatDate, today } from '../../shared/dates';
import { api, useApi, useApiMutation } from '../lib/api';
import { download } from '../lib/download';
import { PrivateText } from './Private';
import { Button, Callout, Card, failedToLoad, Field, Input, Loading, LoadState, StaleNote, StatusBadge, useToast } from './ui';

interface ApprovalDraft {
  date: string;
  director: string;
  office: string;
  activities: string;
}
const draftOf = (a: CompanyFilingResponse['approval']): ApprovalDraft => ({ date: a.date ?? '', director: a.director ?? '', office: a.registeredOffice ?? '', activities: a.principalActivities ?? '' });

/** What the accounts will say of their approval, given before they are filed; once filed, only what the company did can still change. */
function ApprovalForm({ v, companyId, d, setD, dirty }: { v: CompanyFilingResponse; companyId: string; d: ApprovalDraft; setD: (d: ApprovalDraft) => void; dirty: boolean }) {
  const toast = useToast();
  const filed = Boolean(v.filing);
  const activitiesId = useId();
  const save = useApiMutation(
    () => {
      const text = (s: string) => s.trim() || null;
      return api(`/company-books/${companyId}/accounts/${v.period.end}/approval`, { method: 'PUT', body: { ...(filed ? {} : { approvalDate: d.date || null, signingDirector: text(d.director), registeredOffice: text(d.office) }), principalActivities: text(d.activities) } });
    },
    { onSuccess: () => toast({ tone: 'good', text: 'Approval saved' }) },
  );
  const set = (patch: Partial<ApprovalDraft>) => {
    if (save.error) save.reset();
    setD({ ...d, ...patch });
  };
  const early = d.date !== '' && d.date < v.period.end;
  return (
    <div className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-medium text-ink">Approval</h3>
        <p className="mt-0.5 max-w-[65ch] text-[13px] text-ink-3">{filed ? 'As recorded with the filing. What the company did in the period can still be put right for HMRC’s file.' : 'What the accounts will state, given once the board has approved them. It locks nothing: recording the accounts as filed does that.'}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Approved by the board on" error={early ? `On or after the balance sheet date, ${formatDate(v.period.end)}.` : undefined}>
          <Input type="date" value={d.date} min={v.period.end} max={today()} disabled={filed} onChange={(e) => set({ date: e.target.value })} />
        </Field>
        <Field label="Director who signs">
          <Input className="sensitive" maxLength={120} value={d.director} disabled={filed} onChange={(e) => set({ director: e.target.value })} />
        </Field>
        <Field label="Registered office" hint={filed ? undefined : 'As on the Companies House register.'} className="sm:col-span-2">
          <Input className="sensitive" maxLength={200} value={d.office} disabled={filed} onChange={(e) => set({ office: e.target.value })} />
        </Field>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <label htmlFor={activitiesId} className="text-[13px] font-medium text-ink-2">
            Principal activities
          </label>
          <Input id={activitiesId} maxLength={300} value={d.activities} placeholder="Pottery classes" onChange={(e) => set({ activities: e.target.value })} />
          <span className="text-xs text-ink-3">What the company did in the period, in a few words. HMRC’s checks refuse accounts without it.</span>
        </div>
      </div>
      {save.error && (
        <p className="text-[13px] text-bad-ink" role="alert">
          <PrivateText>{save.error.message}</PrivateText>
        </p>
      )}
      <div>
        <Button size="sm" disabled={!dirty || early} loading={save.isPending} onClick={() => save.mutate(undefined)}>
          Save approval
        </Button>
      </div>
    </div>
  );
}

/** One of the two files: who takes it, whether it can be made, what stops it, and the button that saves it. */
function FileRow({ title, words, ready, missing, held, name, path }: { title: string; words: string; ready: boolean; missing: { key: string; text: string }[]; held: boolean; name: string; path: string }) {
  const toast = useToast();
  const why = useId();
  const get = useApiMutation(() => download(path, name, 'application/xhtml+xml'), {
    onSuccess: () => toast({ tone: 'good', text: `Saved ${name}` }),
    onError: (e) => toast({ tone: 'bad', text: <PrivateText>{e.message}</PrivateText> }),
  });
  const blocked = !ready || held;
  return (
    <li className="flex flex-col gap-2 border-t border-line py-4 first:border-t-0 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_18rem]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-ink">{title}</span>
            {ready ? <StatusBadge status="good">Ready</StatusBadge> : <StatusBadge status="warn">Not ready</StatusBadge>}
          </div>
          <p className="mt-0.5 max-w-[65ch] text-[13px] text-ink-3">{words}</p>
        </div>
        <Button size="sm" icon={<Download className="size-3.5" aria-hidden />} disabled={blocked} loading={get.isPending} aria-describedby={blocked ? why : undefined} onClick={() => get.mutate(undefined)}>
          Download
        </Button>
      </div>
      {blocked && (
        <div id={why} className="text-[13px] text-ink-2">
          {ready ? (
            <p>Save the approval first: the file states what was last saved.</p>
          ) : (
            <ul className="flex max-w-[75ch] list-disc flex-col gap-1 pl-5">
              {missing.map((b) => (
                <li key={`${b.key}:${b.text}`}>
                  <PrivateText rules>{b.text}</PrivateText>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

function ReadyCard({ v, companyId, r }: { v: CompanyFilingResponse; companyId: string; r: IxbrlReadiness }) {
  const initial = draftOf(v.approval);
  const [d, setD] = useState(initial);
  const dirty = JSON.stringify(d) !== JSON.stringify(initial);
  const path = `/company-books/${companyId}/accounts/${v.period.end}/ixbrl`;
  return (
    <Card title="Approval and iXBRL files" description="The accounts as tagged files for filing software. They are made on this machine and saved to yours: nothing is sent to Companies House or HMRC.">
      <div className="flex flex-col gap-5">
        <ApprovalForm v={v} companyId={companyId} d={d} setD={setD} dirty={dirty} />
        <ul className="border-t border-line pt-4" aria-label="iXBRL files">
          <FileRow title="Companies House accounts" words="The micro-entity balance sheet, its notes and statements. No profit and loss account, which a micro-entity need not file there." ready={r.ready} missing={r.blockers} held={dirty} name={r.fileName} path={path} />
          <FileRow
            title="HMRC accounts, with profit and loss"
            words="The same accounts with the profit and loss account, which HMRC takes beside a CT600."
            ready={r.profitAndLoss.ready}
            missing={[...r.blockers, ...r.profitAndLoss.blockers]}
            held={dirty}
            name={r.fileName.replace(/\.xhtml$/, '-with-profit-and-loss.xhtml')}
            path={`${path}?profitAndLoss=1`}
          />
        </ul>
        {r.warnings.length > 0 && (
          <Callout tone="warn" title="Worth checking: these do not stop the files">
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {r.warnings.map((w) => (
                <li key={w}>
                  <PrivateText rules>{w}</PrivateText>
                </li>
              ))}
            </ul>
          </Callout>
        )}
        <p className="text-xs text-ink-3">Tagged with the {r.taxonomy.suite} taxonomy. Open each file in a browser and check every figure before your filing software sends it.</p>
      </div>
    </Card>
  );
}

/** The period's approval and its two files. */
export function IxbrlCard({ v, companyId }: { v: CompanyFilingResponse; companyId: string }) {
  const q = useApi<IxbrlReadiness>(['company-ixbrl', companyId, v.period.end], `/company-books/${companyId}/accounts/${v.period.end}/ixbrl/readiness`);
  if (failedToLoad(q)) return <LoadState query={q} what="the iXBRL files’ checks" />;
  // The period before's answer shows while another loads: wait for this one's.
  if (!q.data || q.data.company.id !== companyId || q.data.period.end !== v.period.end) return <Loading label="Checking the iXBRL files…" />;
  // Keyed by what is saved: a save starts the form again from it.
  return (
    <>
      <StaleNote query={q} />
      <ReadyCard key={`${v.period.end}:${JSON.stringify(v.approval)}`} v={v} companyId={companyId} r={q.data} />
    </>
  );
}
