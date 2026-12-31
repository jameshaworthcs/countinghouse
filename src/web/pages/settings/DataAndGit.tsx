import { GitCommitHorizontal } from 'lucide-react';
import { useState } from 'react';
import type { Settings as SettingsT } from '../../../shared/schema';
import { Button, Callout, Card, failedToLoad, Input, KeyValue, LoadState, StaleNote, Switch, tableClasses, useToast } from '../../components/ui';
import { api, useApi, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn, timeAgo } from '../../lib/format';
import { useSystem } from '../../lib/system';

export function DataAndGit() {
  const { data } = useAppData();
  const toast = useToast();
  const sys = useSystem();
  const log = useApi<{ hash: string; date: string; subject: string }[]>(['git-log'], '/git/log?limit=25');
  const [s, setS] = useState<SettingsT>(data.settings);
  const save = useApiMutation((next: SettingsT) => api('/settings', { method: 'PUT', body: next as unknown as Record<string, unknown> }), { onSuccess: () => toast({ tone: 'good', text: 'Saved' }) });
  const commit = useApiMutation(() => api('/git/commit', { method: 'POST' }), { onSuccess: () => toast({ tone: 'good', text: 'Committed' }) });
  const g = sys.data?.git;
  const setGit = (patch: Partial<SettingsT['git']>) => {
    const next = { ...s, git: { ...s.git, ...patch } };
    setS(next);
    save.mutate(next);
  };
  return (
    <div className="flex flex-col gap-5">
      <Card title="Version history (git)" description="Each data commit records changes you can review or undo.">
        {g && !g.enabled && <Callout tone="neutral" className="mb-3">This data directory is not committed to git (demo data, or not inside a repository).</Callout>}
        <Switch checked={s.git.autoCommit} onChange={(v) => setGit({ autoCommit: v })} label="Commit changes automatically" description="One commit per import or edit, touching only the data directory" />
        <Switch checked={s.git.trackDocuments} onChange={(v) => setGit({ trackDocuments: v })} label="Keep original documents in git" description="Statements and screenshots under data/documents are committed too (roughly 0.1–1 MB each)" />
        {g?.enabled && (
          <div className="mt-4 flex flex-wrap items-center gap-3 text-[13px] text-ink-2">
            <GitCommitHorizontal className="size-4 text-ink-3" />
            <span>
              Branch <code>{g.branch}</code> · {g.dirty ? `${g.dirty} uncommitted change(s)` : 'clean'}
              {g.remote ? ` · ${g.ahead ?? 0} ahead of ${g.remote}` : ' · no remote'}
            </span>
            {g.dirty > 0 && (
              <Button size="sm" loading={commit.isPending} onClick={() => commit.mutate(undefined)}>
                Commit now
              </Button>
            )}
          </div>
        )}
        {g?.lastError && <Callout tone="bad" className="mt-3">{g.lastError}</Callout>}
        {g?.remoteWarning && (
          <Callout tone={g.remotes?.some((r) => r.public) ? 'bad' : 'warn'} className="mt-3">
            {g.remoteWarning}
          </Callout>
        )}
      </Card>
      {failedToLoad(log) && (
        <Card title="Recent data commits">
          <LoadState query={log} what="the recent commits" />
        </Card>
      )}
      {log.data && log.data.length > 0 && (
        <Card title="Recent data commits" padded={false}>
          <StaleNote query={log} className="px-5 pb-2" />
          <ul className="divide-y divide-line border-t border-line">
            {log.data.map((c) => (
              <li key={c.hash} className="flex items-center gap-3 px-5 py-2 text-[13px]">
                <code className="text-ink-3">{c.hash}</code>
                <span className="min-w-0 flex-1 truncate text-ink">{c.subject}</span>
                <span className="text-ink-3">{timeAgo(c.date)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <Card title="Where things live">
        <LoadState query={sys} what="where things live" compact className="mb-3" />
        <KeyValue
          items={[
            ['Data', <code>{sys.data?.dataDir}</code>],
            ['Inbox folder', <code>{sys.data?.inboxDir}</code>],
            ['Work area (unreviewed uploads)', <code>{sys.data?.workDir}</code>],
            ['Data format', `v${sys.data?.formatVersion ?? '?'} · see docs/DATA_FORMAT.md`],
            ['App version', sys.data?.version],
            ['Stored', sys.data ? `${sys.data.counts.accounts} accounts, ${sys.data.counts.transactions.toLocaleString()} transactions, ${sys.data.counts.balances} balances, ${sys.data.counts.figures} tax figures, ${sys.data.counts.imports} imports` : ''],
            ['Signed in as', sys.data?.auth.user ? `${sys.data.auth.user}${sys.data.auth.method === 'oidc' ? ` (with ${sys.data.auth.provider ?? 'OIDC'})` : ''}` : (sys.data?.auth.configured ? '—' : 'local access (no login configured)')],
          ]}
        />
      </Card>
      <InstitutionsCard />
    </div>
  );
}

function InstitutionsCard() {
  // Yours, then those only a company's accounts are at (marked): each can be given its group here.
  const { allInstitutions } = useAppData();
  const update = useApiMutation((v: { id: string; fscsGroup: string }) => api(`/institutions/${v.id}`, { method: 'PATCH', body: { fscsGroup: v.fscsGroup || null } }));
  if (!allInstitutions.length) return null;
  return (
    <Card title="Providers and FSCS groups" description="Brands that share a banking licence share one FSCS limit. Give them the same group name." padded={false}>
      <table className={tableClasses.table}>
        <tbody>
          {allInstitutions.map((i) => (
            <tr key={i.id}>
              <td className={tableClasses.td}>
                {i.name}
                {i.company && <span className="ml-2 text-[12px] text-ink-3">a company’s accounts only</span>}
              </td>
              <td className={cn(tableClasses.td, 'text-ink-3')}>{i.kind.replace(/_/g, ' ')}</td>
              <td className={cn(tableClasses.td, 'w-56')}>
                <Input defaultValue={i.fscsGroup ?? ''} placeholder={i.id} className="h-8" onBlur={(e) => e.target.value !== (i.fscsGroup ?? '') && update.mutate({ id: i.id, fscsGroup: e.target.value.trim() })} aria-label={`FSCS group for ${i.name}`} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
