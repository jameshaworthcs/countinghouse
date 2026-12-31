import { Copy, KeyRound } from 'lucide-react';
import { useState } from 'react';
import type { TokensResponse } from '../../../shared/api';
import { formatDate } from '../../../shared/dates';
import { Badge, Button, Callout, Card, Checkbox, Dialog, Field, Input, LoadState, Select, SortHeader, StaleNote, StatusBadge, tableClasses, TableScroll, useToast } from '../../components/ui';
import { api, useApi, useApiMutation } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { cn } from '../../lib/format';
import { Sorted } from '../../lib/sort';
import { SessionsLink } from '../../components/SessionsLink';

const SCOPE_NAMES: Record<string, string> = { read: 'Read', imports: 'Import upkeep', records: 'Agent records', jobs: 'Jobs' };
const whenTime = (iso: string) => `${formatDate(iso.slice(0, 10))} ${iso.slice(11, 16)}`;

/** Tokens for agents (docs/SELF_HOSTING.md, "Agent access"): made, seen and revoked only here. */
export function AgentAccess() {
  const toast = useToast();
  const { data } = useAppData();
  const q = useApi<TokensResponse>(['tokens'], '/tokens');
  // Until you type one, a new token is named for the server it is made on.
  const [typed, setName] = useState<string>();
  const name = typed ?? `Claude Code on ${data.demo ? 'this server' : (q.data?.host ?? 'this server')}`;
  const [scopes, setScopes] = useState<string[]>(['imports']);
  const [days, setDays] = useState('90');
  const [made, setMade] = useState<{ token: string; name: string } | null>(null);
  const create = useApiMutation(() => api<{ token: string; view: { name: string } }>('/tokens', { body: { name, scopes, days: Number(days) } }), { onSuccess: (r) => setMade({ token: r.token, name: r.view.name }) });
  const revoke = useApiMutation((id: string) => api(`/tokens/${id}/revoke`, { method: 'POST' }), { onSuccess: () => toast({ tone: 'good', text: 'Revoked: the token stops working now' }) });
  const d = q.data;
  const toggle = (id: string, on: boolean) => setScopes((s) => (on ? [...new Set([...s, id])] : s.filter((x) => x !== id)));
  const copy = () => {
    if (!made) return;
    navigator.clipboard.writeText(made.token).then(
      () => toast({ tone: 'good', text: 'Copied' }),
      () => toast({ tone: 'bad', text: 'Could not copy: select the token and copy it' }),
    );
  };
  if (!d) return <LoadState query={q} what="your tokens" />;
  return (
    <div className="flex flex-col gap-5">
      <StaleNote query={q} />
      <Card title="Agent access" description="Tokens allow API access without signing in. Every use is logged. Only a hash is stored in the work area, outside your data and git.">
        <p className="mb-4 text-[13px] text-ink-2">
          Every token can read everything, and change only what you tick. No token can commit, dismiss or discard an import, change transactions, balances, figures, accounts or settings, or make and revoke tokens.
        </p>
        <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </Field>
          <Field label="Expires after">
            <Select value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">7 days</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">1 year</option>
            </Select>
          </Field>
        </div>
        <div className="mt-3 flex flex-col gap-2 text-[13px]">
          {d.scopes.map((s) => (
            <Checkbox key={s.id} checked={s.id === 'read' || scopes.includes(s.id)} disabled={s.id === 'read'} onChange={(v) => toggle(s.id, v)} label={s.label} />
          ))}
        </div>
        <div className="mt-4 flex justify-end">
          <Button variant="primary" icon={<KeyRound className="size-4" />} loading={create.isPending} disabled={!name.trim()} onClick={() => create.mutate(undefined)}>
            Create token
          </Button>
        </div>
        {create.error && <Callout tone="bad" className="mt-3">{create.error.message}</Callout>}
      </Card>
      <Dialog
        open={made !== null}
        onOpenChange={(o) => !o && setMade(null)}
        title="Your new token"
        description={made?.name}
        footer={
          <Button variant="primary" onClick={() => setMade(null)}>
            Done
          </Button>
        }
      >
        <div className="flex flex-col gap-3 text-[13px] text-ink-2">
          <p>This is the only time it is shown. If it is lost, revoke it and make another.</p>
          <code className="block rounded-lg bg-panel-2 p-3 font-mono text-[12px] break-all text-ink select-all">{made?.token}</code>
          <div>
            <Button size="sm" icon={<Copy className="size-3.5" />} onClick={copy}>
              Copy
            </Button>
          </div>
          <p>
            For agents on this server, keep it where <code>npm run api</code> looks. Run this, paste the token, press Enter, then Ctrl-D:
          </p>
          <code className="block rounded-lg bg-panel-2 p-3 font-mono text-[12px] break-all text-ink">mkdir -p ~/.config/finance && (umask 077; cat &gt; ~/.config/finance/token)</code>
        </div>
      </Dialog>
      <Card title="Tokens" padded={false}>
        {d.tokens.length === 0 ? (
          <p className="border-t border-line px-5 py-4 text-[13px] text-ink-3">No tokens yet.</p>
        ) : (
          <TableScroll label="Tokens" className="border-t border-line">
            <Sorted rows={d.tokens} columns={{ name: { value: (t) => t.name }, can: { value: (t) => t.scopes.map((s) => SCOPE_NAMES[s] ?? s).join(', ') }, expires: { value: (t) => t.expiresAt }, used: { value: (t) => t.lastUsedAt, first: 'desc' } }}>
              {({ rows, sortProps }) => (
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <SortHeader label="Name" sort={sortProps('name')} />
                      <SortHeader label="Can" sort={sortProps('can')} />
                      <SortHeader label="Expires" sort={sortProps('expires')} />
                      <SortHeader label="Last used" sort={sortProps('used')} />
                      <th className={cn(tableClasses.th, 'relative')}><span className="sr-only">Revoke</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((t) => (
                      <tr key={t.id}>
                        <td className={tableClasses.td}>{t.name}</td>
                        <td className={tableClasses.td}>{t.scopes.map((s) => SCOPE_NAMES[s] ?? s).join(', ')}</td>
                        <td className={tableClasses.td}>{formatDate(t.expiresAt.slice(0, 10))}</td>
                        <td className={tableClasses.td}>{t.lastUsedAt ? `${whenTime(t.lastUsedAt)}${t.lastUsedFrom ? ` from ${t.lastUsedFrom}` : ''}` : 'never'}</td>
                        <td className={cn(tableClasses.td, 'text-right')}>
                          {t.status === 'active' ? (
                            <Button size="sm" loading={revoke.isPending && revoke.variables === t.id} onClick={() => revoke.mutate(t.id)}>
                              Revoke
                            </Button>
                          ) : (
                            <Badge tone="muted">{t.status === 'revoked' ? 'Revoked' : 'Expired'}</Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Sorted>
          </TableScroll>
        )}
      </Card>
      <Card title="Recent uses" description={<>Last 30 token requests, including refusals. Full activity in <SessionsLink>Agent sessions</SessionsLink>.</>} padded={false}>
        {d.uses.length === 0 ? (
          <p className="border-t border-line px-5 py-4 text-[13px] text-ink-3">No token has been used yet.</p>
        ) : (
          <TableScroll label="Recent uses" className="border-t border-line">
            <Sorted rows={d.uses} columns={{ when: { value: (u) => u.at, first: 'desc' }, token: { value: (u) => u.name }, request: { value: (u) => `${u.path} ${u.method}` }, answer: { value: (u) => u.status }, from: { value: (u) => u.from } }}>
              {({ rows, sortProps }) => (
                <table className={tableClasses.table}>
                  <thead>
                    <tr>
                      <SortHeader label="When" sort={sortProps('when')} />
                      <SortHeader label="Token" sort={sortProps('token')} />
                      <SortHeader label="Request" sort={sortProps('request')} />
                      <SortHeader label="Answer" sort={sortProps('answer')} />
                      <SortHeader label="From" sort={sortProps('from')} />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((u, i) => (
                      <tr key={`${u.at}-${i}`}>
                        <td className={cn(tableClasses.td, 'whitespace-nowrap')}>{whenTime(u.at)}</td>
                        <td className={tableClasses.td}>{u.name}</td>
                        <td className={cn(tableClasses.td, 'font-mono text-[12px]')}>
                          {u.method} {u.path}
                        </td>
                        <td className={tableClasses.td}>{u.status < 400 ? <StatusBadge status="good">{u.status}</StatusBadge> : <StatusBadge status="bad">{u.status}</StatusBadge>}</td>
                        <td className={tableClasses.td}>{u.from}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Sorted>
          </TableScroll>
        )}
      </Card>
    </div>
  );
}
