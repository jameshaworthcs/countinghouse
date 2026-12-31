import { Archive, ChevronRight, CircleCheck, CircleDashed, CopyCheck, FileImage, FileSpreadsheet, FileText, FolderInput, LoaderCircle, Search, Sparkles, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { CaptureAskView, CaptureItemView, CaptureResponse, ImportHistoryResponse, ImportListResponse, MonthlyChecklistResponse } from '../../shared/api';
import { coveredSpans } from '../../shared/coverage';
import type { ImportRecord } from '../../shared/schema';
import { resolveFallbackTarget, resolveTask } from '../../shared/task-table';
import { Badge, Button, ButtonLink, Callout, Card, Checkbox, EmptyState, failedToLoad, Input, Loading, LoadState, PageHeader, Pager, StaleNote, StatusBadge, useDebounced, useToast } from '../components/ui';
import { LABEL_BATCH } from '../../shared/api';
import { ProposalQueue } from '../components/Proposals';
import { DropZone, FilePickerButton } from '../components/Upload';
import { api, qs, useApi, useApiMutation, useFirstTry } from '../lib/api';
import { useAppData } from '../lib/data';
import { cn, fileSize, formatDate, formatMonth, money, plural, timeAgo } from '../lib/format';
import { readerOf, readingLine } from '../lib/import-status';
import { DiscardDialog } from '../components/DiscardImport';
import { PrivateText } from '../components/Private';
import { OlderReadings } from '../components/ReadAgain';
import { useHashPart } from '../lib/scroll';
import { useDemoText, useSystem } from '../lib/system';

type Pending = ImportListResponse['pending'][number];

export function FileIcon({ mediaType, className }: { mediaType: string; className?: string }) {
  const Icon = mediaType.startsWith('image/') ? FileImage : mediaType === 'application/pdf' ? FileText : FileSpreadsheet;
  return <Icon className={cn('size-5 shrink-0 text-ink-3', className)} aria-hidden />;
}

export function importStatus(r: Pick<ImportRecord, 'status'> & { nothingNew?: unknown }) {
  // Understood, and adds nothing: not a problem, and nothing to commit.
  if (r.status === 'review' && r.nothingNew) {
    return (
      <Badge tone="neutral" icon={<CopyCheck className="size-3.5" aria-hidden />}>
        Nothing new
      </Badge>
    );
  }
  switch (r.status) {
    case 'queued':
      return <StatusBadge status="pending">Queued</StatusBadge>;
    case 'processing':
      return <StatusBadge status="pending">Reading…</StatusBadge>;
    case 'needs_mapping':
      return <StatusBadge status="warn">Map columns</StatusBadge>;
    case 'review':
      return <StatusBadge status="info">Ready to review</StatusBadge>;
    case 'failed':
      return <StatusBadge status="bad">Failed</StatusBadge>;
    case 'committed':
      return <StatusBadge status="good">Committed</StatusBadge>;
    default:
      return <Badge tone="muted">{r.status}</Badge>;
  }
}

/** What it holds, in a line: its amounts in the currency of the account they are for. */
function describeDraft(p: Pending, accountName: (id: string) => string): string {
  if (!p.draft) return '';
  const { documentType } = p.draft;
  const parts = p.draft.sections.map((s) => {
    const name = s.target.mode === 'existing' ? accountName(s.target.accountId) : s.target.mode === 'new' ? `new: ${s.target.account.name}` : 'skipped';
    const n = s.transactions.filter((t) => t.include).length;
    const bits = [n ? plural(n, 'transaction') : '', s.recordBalance && s.balance !== undefined ? money(s.balance, { currency: s.currency }) : ''].filter(Boolean);
    // With nothing else to record, the days it covers.
    if (!bits.length) bits.push(...coveredSpans({ documentType, sections: [s] }).map((span) => `covers ${span}`));
    return `${name}${bits.length ? ` (${bits.join(', ')})` : ''}`;
  });
  if (p.draft.figures.length) parts.push(plural(p.draft.figures.length, 'tax figure'));
  return parts.join(' · ');
}

function QueueItem({ p }: { p: Pending }) {
  const demoText = useDemoText();
  const { accountName, data } = useAppData();
  const toast = useToast();
  const sys = useSystem();
  // What is committed or filed is the import as this row shows it: changed since, it is refused. The
  // list is asked for again either way, so the row shows it as it is now.
  const seen = { importId: p.id, revision: p.revision ?? 0 };
  const refresh = { onError: () => undefined };
  const commit = useApiMutation(() => api(`/imports/${p.id}/commit`, { body: seen }), { ...refresh, onSuccess: () => toast({ tone: 'good', text: `${p.document.fileName} committed` }) });
  const discard = useApiMutation(() => api(`/imports/${p.id}`, { method: 'DELETE' }), { ...refresh, onSuccess: () => toast({ tone: 'neutral', text: `${p.document.fileName} discarded` }) });
  const [discarding, setDiscarding] = useState(false);
  const dismiss = useApiMutation(() => api(`/imports/${p.id}/dismiss`, { body: seen }), { ...refresh, onSuccess: () => toast({ tone: 'good', text: `${p.document.fileName} filed with your documents; nothing recorded` }) });
  const busy = p.status === 'processing' || p.status === 'queued';
  const nothingNew = p.status === 'review' ? p.nothingNew : undefined;
  return (
    <li className="px-5 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
      <div className="flex min-w-0 flex-1 items-start gap-3">
      {busy ? <LoaderCircle className="mt-0.5 size-5 shrink-0 animate-spin text-accent" /> : <FileIcon mediaType={p.document.mediaType} className="mt-0.5" />}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Link to={`/import/${p.id}`} className="truncate text-sm font-medium text-ink hover:underline">
            {p.document.fileName}
          </Link>
          {importStatus(p)}
        </div>
        <div className={cn('text-[13px] text-ink-3', nothingNew ? 'line-clamp-2' : 'truncate')}>
          {busy
            ? `${fileSize(p.document.size)} · ${readingLine(p, readerOf(p.readOptions, data.settings, sys.data?.providers))}`
            : p.status === 'failed'
              ? <PrivateText>{demoText(p.extraction.error)}</PrivateText>
              : nothingNew
                ? <PrivateText>{nothingNew.reason}</PrivateText>
                : <PrivateText>{describeDraft(p, accountName)}</PrivateText>}
        </div>
        {p.status === 'review' && p.readiness && !p.readiness.ready && !nothingNew && <div className="text-xs text-ink-3">Needs a look: {p.readiness.reasons.join(', ')}</div>}
      </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        {p.status === 'review' && p.readiness?.ready && (
          <Button size="sm" variant="primary" loading={commit.isPending} onClick={() => commit.mutate(undefined)}>
            Commit
          </Button>
        )}
        {nothingNew && (
          <Button size="sm" icon={<Archive className="size-3.5" />} loading={dismiss.isPending} onClick={() => dismiss.mutate(undefined)}>
            Dismiss
          </Button>
        )}
        {!busy && (
          <ButtonLink to={`/import/${p.id}`} size="sm" icon={<ChevronRight className="size-3.5" />}>
            {p.status === 'needs_mapping' ? 'Map' : p.status === 'failed' ? 'Details' : 'Review'}
          </ButtonLink>
        )}
        <button className="rounded-lg p-2 text-ink-3 hover:bg-panel-2 hover:text-bad-ink" aria-label={`Discard ${p.document.fileName}`} title="Discard" disabled={discard.isPending} onClick={() => setDiscarding(true)}>
          <Trash2 className="size-4" />
        </button>
      </div>
      </div>
      {/* What it could not do is said across the row, and stays until it is tried again. */}
      {[
        { title: 'It was not committed', error: commit.error },
        { title: 'It was not filed', error: dismiss.error },
        { title: 'It was not discarded', error: discarding ? null : discard.error },
      ].map(
        ({ title, error }) =>
          error && (
            <Callout key={title} tone="bad" title={title} className="mt-2">
              <PrivateText>{error.message}</PrivateText>
            </Callout>
          ),
      )}
      <DiscardDialog fileName={p.document.fileName} open={discarding} onOpenChange={setDiscarding} onDiscard={() => discard.mutate(undefined)} discarding={discard.isPending} error={discard.error} />
    </li>
  );
}

function EngineLine() {
  const sys = useSystem();
  const { data } = useAppData();
  if (!sys.data) return null;
  const providers = sys.data.providers ?? [];
  const read = resolveTask(
    'read-document',
    data.settings.models.tasks,
    providers.map((p) => ({ meta: p, models: p.models })),
  );
  const provider = providers.find((p) => p.id === read.engine);
  const engine = sys.data.engines.find((e) => e.id === sys.data.selectedEngine);
  const fb = resolveFallbackTarget('read-document', data.settings.models.tasks['read-document']);
  const fbProvider = fb ? providers.find((p) => p.id === fb.engine) : undefined;
  const fbName = fbProvider ? (fbProvider.id === 'claude-cli' || fbProvider.id === 'claude-api' ? 'Claude' : fbProvider.label) : fb?.engine;
  return (
    <p className="text-[13px] text-ink-3">
      <Sparkles className="mr-1 inline size-3.5 align-[-2px] text-accent" />
      PDFs and screenshots are read by{' '}
      {read.engine === 'ocr' ? (
        <span className="text-ink-2">offline OCR (lower accuracy)</span>
      ) : provider ? (
        <span className="text-ink-2">
          {provider.locality === 'local'
            ? `${provider.id === 'inference' ? 'the local model' : provider.label} (${read.model}) on this machine${fbName ? ` (or ${fbName}${fbProvider && fbProvider.locality === 'external' ? `, sending to ${fbProvider.destination},` : ''} when it cannot)` : ', so they stay here'}`
            : `${provider.label}${read.model ? ` (${read.model})` : ''}, which sends them to ${provider.destination}`}
          {provider.id === 'inference' && !provider.available ? ' (not answering now: uploads wait for it)' : ''}
        </span>
      ) : engine ? (
        <span className="text-ink-2">
          {engine.id === 'inference' ? `the local model (${read.model}${fbName ? `, or ${fbName} when it cannot` : ''}) on this machine, so they stay here` : engine.id === 'claude-cli' ? `Claude (${read.model}) via your Claude login` : engine.id === 'claude-api' ? `the Claude API (${read.model})` : 'offline OCR (lower accuracy)'}
          {engine.external ? ', which sends them to Anthropic' : ''}
          {engine.id === 'inference' && !engine.available ? ' (not answering now: uploads wait for it)' : ''}
        </span>
      ) : (
        <span className="text-bad-ink">nothing yet: no engine is set up</span>
      )}
      . CSV, OFX, QIF and TXT exports, HMRC’s pages saved from gov.uk and payslips in a layout known here are read on this machine.{' '}
      <Link to="/settings#extraction" className="text-accent hover:underline">
        Change
      </Link>
    </p>
  );
}

function CaptureAskRow({ itemId, ask }: { itemId: string; ask: CaptureAskView }) {
  const tick = useApiMutation((done: boolean) => api(`/capture/${itemId}/asks/${ask.id}`, { method: 'PATCH', body: { done } }));
  const byData = ask.state === 'done' && !ask.tickedByYou;
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      {byData ? (
        <CircleCheck className="mt-0.5 size-4 shrink-0 text-good-ink" aria-label="Done: your data shows it" />
      ) : (
        <Checkbox className="mt-0.5" checked={ask.state === 'done'} disabled={tick.isPending} onChange={(v) => tick.mutate(v)} ariaLabel={`Collected: ${ask.what}`} />
      )}
      <div className="min-w-0 flex-1 text-[13px]">
        <div className={cn('text-ink', ask.state === 'done' && 'text-ink-3 line-through decoration-ink-3/40')}><PrivateText>{ask.what}</PrivateText></div>
        {ask.state !== 'done' && ask.how && <div className="mt-0.5 text-[13px] text-ink-3"><PrivateText>{ask.how}</PrivateText></div>}
        {ask.state !== 'done' && ask.why && <div className="mt-0.5 text-[13px] text-ink-3">Why: <PrivateText>{ask.why}</PrivateText></div>}
        {ask.progress && <div className={cn('mt-0.5 text-xs', ask.state === 'partial' ? 'text-warn-ink' : 'text-ink-3')}><PrivateText>{ask.progress}</PrivateText></div>}
        {ask.state !== 'done' && ask.checkedByData && <div className="mt-0.5 text-xs text-ink-3">Ticks itself once imported.</div>}
      </div>
    </li>
  );
}

function CaptureItemRow({ item }: { item: CaptureItemView }) {
  const skip = useApiMutation((skipped: boolean) => api(`/capture/${item.id}`, { method: 'PATCH', body: { skipped } }));
  const left = item.asks.filter((a) => a.state !== 'done').length;
  return (
    <li className={cn('px-5 py-3.5', item.skipped && 'opacity-60')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {item.done ? <CircleCheck className="size-4 shrink-0 text-good-ink" /> : <CircleDashed className="size-4 shrink-0 text-ink-3" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {item.accountId ? (
              <Link to={`/accounts/${item.accountId}`} className="text-sm font-medium text-ink hover:underline">
                {item.title}
              </Link>
            ) : (
              <span className="text-sm font-medium text-ink">{item.title}</span>
            )}
            {item.priority === 'high' && !item.done && !item.skipped && <Badge tone="accent">first</Badge>}
            {item.skipped && <Badge tone="muted">skipped</Badge>}
            {!item.done && !item.skipped && <span className="text-xs text-ink-3">{plural(left, 'thing')} left</span>}
          </div>
          {item.note && !item.done && <div className="mt-0.5 text-[13px] text-ink-3"><PrivateText>{item.note}</PrivateText></div>}
        </div>
        <div className="flex items-center gap-2">
          {!item.done && !item.skipped && (
            <FilePickerButton accountId={item.accountId} size="sm" icon={<Upload className="size-3.5" />}>
              Upload
            </FilePickerButton>
          )}
          {!item.done && (
            <Button size="sm" variant="ghost" loading={skip.isPending} onClick={() => skip.mutate(!item.skipped)}>
              {item.skipped ? 'Restore' : 'Skip'}
            </Button>
          )}
        </div>
      </div>
      {!item.skipped && (
        <ul className="mt-1.5 pl-6.5">
          {item.asks.map((a) => (
            <CaptureAskRow key={a.id} itemId={item.id} ask={a} />
          ))}
        </ul>
      )}
    </li>
  );
}

/** What to collect from each provider for a big import; items come from data/capture.json. */
function CaptureList() {
  const q = useApi<CaptureResponse>(['capture'], '/capture');
  const [showAll, setShowAll] = useState(false);
  const c = q.data;
  const ready = Boolean(c?.items.length);
  useHashPart(ready);
  if (failedToLoad(q)) return <Card title="Capture list"><LoadState query={q} what="the capture list" /></Card>;
  if (!c || !c.items.length) return null;
  const open = c.items.filter((i) => !i.done && !i.skipped);
  const rest = c.items.length - open.length;
  const shown = showAll ? c.items : open;
  return (
    <Card
      id="capture"
      title="Capture list"
      description={`${c.asksDone} of ${plural(c.asks, 'thing')} collected. Statements and valuations tick themselves once imported; tick the rest as you collect them.`}
      padded={false}
      actions={
        rest > 0 ? (
          <Button size="sm" variant="ghost" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Hide done and skipped' : `Show done and skipped (${rest})`}
          </Button>
        ) : undefined
      }
    >
      <StaleNote query={q} className="px-5 pb-2" />
      <div className="mx-5 mb-3 h-1.5 overflow-hidden rounded-full bg-panel-2" role="progressbar" aria-valuemin={0} aria-valuemax={c.asks} aria-valuenow={c.asksDone} aria-label="Collected">
        <div className="h-full rounded-full bg-[var(--seq-5)]" style={{ width: `${c.asks ? (c.asksDone / c.asks) * 100 : 0}%` }} />
      </div>
      {shown.length ? (
        <ul className="divide-y divide-line border-t border-line">
          {shown.map((i) => (
            <CaptureItemRow key={i.id} item={i} />
          ))}
        </ul>
      ) : (
        <div className="flex items-center gap-2 border-t border-line px-5 py-4 text-[13px] text-good-ink">
          <CircleCheck className="size-4" /> Everything on the list is collected.
        </div>
      )}
    </Card>
  );
}

function Monthly() {
  const q = useApi<MonthlyChecklistResponse>(['monthly'], '/monthly');
  const m = q.data;
  if (!m) return failedToLoad(q) ? <Card title="Monthly update"><LoadState query={q} what="what each account needs" /></Card> : <Loading />;
  if (!m.total) return null;
  return (
    <Card title={`Monthly update · ${formatMonth(m.month)}`} description={`${m.done} of ${m.total} accounts are up to date. Upload straight onto an account to skip matching.`} padded={false}>
      <StaleNote query={q} className="px-5 pb-2" />
      <ul className="divide-y divide-line border-t border-line">
        {m.items.map((i) => (
          <li key={i.accountId} className="flex flex-wrap items-center gap-3 px-5 py-3">
            {i.due ? <TriangleAlert className={cn('size-4 shrink-0', i.status === 'due' ? 'text-ink-3' : 'text-warn-ink')} /> : <CircleCheck className="size-4 shrink-0 text-good-ink" />}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Link to={`/accounts/${i.accountId}`} className="text-sm font-medium text-ink hover:underline">
                  {i.name}
                </Link>
                <span className="text-xs text-ink-3">{i.want} · {i.lastData ? `latest data ${formatDate(i.lastData)} (${timeAgo(i.lastData)})` : 'no data yet'}</span>
              </div>
              {i.due && <div className="mt-0.5 text-[13px] text-ink-3">{i.tip}</div>}
            </div>
            {i.due && (
              <FilePickerButton accountId={i.accountId} size="sm" icon={<Upload className="size-3.5" />}>
                Upload
              </FilePickerButton>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/**
 * Every committed import, the latest first, a page at a time, by its name when it has one. The page
 * and the search are kept in the address (`?history=`, `?hq=`), so coming back from an import's
 * page returns to them.
 */
function History() {
  const [params, setParams] = useSearchParams();
  const { data } = useAppData();
  const toast = useToast();
  const asked = Math.max(1, Math.trunc(Number(params.get('history'))) || 1);
  const [search, setSearch] = useState(params.get('hq') ?? '');
  const term = useDebounced(search.trim());
  const q = useApi<ImportHistoryResponse>(['imports', 'history', asked, term], `/imports/history${qs({ page: asked > 1 ? asked : undefined, q: term || undefined })}`);
  const h = q.data;
  const pages = h ? Math.max(1, Math.ceil(h.total / h.pageSize)) : 1;
  const setParam = (key: string, value: string | undefined) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'hq') next.delete('history');
    setParams(next, { replace: true });
  };
  const go = (page: number) => {
    setParam('history', page > 1 ? String(page) : undefined);
    document.getElementById('history')?.scrollIntoView({ block: 'start' });
  };
  // Pressed again before the page knows a run started, it gets that run back (`existing`): no second toast.
  const name = useApiMutation(() => api<{ existing?: true }>('/jobs', { method: 'POST', body: { kind: 'label-imports', params: {} } }), {
    onSuccess: (job) => {
      if (!job.existing) toast({ tone: 'good', text: 'The agent is naming your imports; History updates as it finishes' });
    },
  });
  // While a run you started waits or runs, the button says so and cannot start another.
  const busy = name.isPending || Boolean(h?.naming);
  const offer = data.settings.agents.labelImports && h && (h.unnamed > 0 || h.naming);
  return (
    <Card
      id="history"
      title="History"
      padded={false}
      className="scroll-mt-16 lg:scroll-mt-5"
      actions={
        offer ? (
          <Button size="sm" icon={<Sparkles className="size-3.5" />} loading={busy} onClick={() => name.mutate(undefined)} title={`The agent names up to ${LABEL_BATCH} at a time, from what was read from each`}>
            {h.naming === 'queued' ? 'Waiting to name…' : h.naming === 'running' ? 'Naming…' : `Name ${h.unnamed > LABEL_BATCH ? `${LABEL_BATCH} of ${h.unnamed}` : h.unnamed} with the agent`}
          </Button>
        ) : undefined
      }
    >
      <div className="relative border-t border-line px-5 py-2.5">
        <Search className="pointer-events-none absolute top-1/2 left-8 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
        <Input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setParam('hq', e.target.value.trim() || undefined);
          }}
          placeholder="Search names, files and accounts"
          className="pl-9"
          aria-label="Search history"
        />
      </div>
      <StaleNote query={q} className="border-t border-line px-5 py-1.5" />
      {!h ? (
        <div className="px-5 pb-5">
          <LoadState query={q} what="your import history" />
        </div>
      ) : h.items.length ? (
        <>
          <ul className="divide-y divide-line border-t border-line">
            {h.items.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-5 py-2.5 text-[13px]">
                <FileIcon mediaType={c.mediaType} className="size-4" />
                <div className="min-w-0 flex-1">
                  <Link to={`/import/${c.id}`} className="flex min-w-0 items-center gap-1.5 text-ink hover:underline">
                    <span className={c.label ? 'line-clamp-2 sm:truncate' : 'truncate'}>{c.label?.text ?? c.fileName}</span>
                    {c.label?.setBy === 'agent' && <Sparkles className="size-3 shrink-0 text-ink-3" aria-label="Named by the agent" />}
                  </Link>
                  {c.label && <div className="truncate text-xs text-ink-3">{c.fileName}</div>}
                </div>
                <span className="hidden text-ink-3 sm:inline">
                  {c.result?.nothingNew ? 'filed, nothing new' : c.result ? [c.result.transactionsAdded ? `+${plural(c.result.transactionsAdded, 'transaction')}` : '', c.result.balancesAdded ? 'balance' : '', c.result.holdingsAdded ? 'holdings' : '', c.result.figuresAdded ? plural(c.result.figuresAdded, 'figure') : ''].filter(Boolean).join(', ') : ''}
                </span>
                <span className="w-24 shrink-0 text-right text-ink-3">{c.committedAt ? formatDate(c.committedAt.slice(0, 10)) : ''}</span>
              </li>
            ))}
          </ul>
          {pages > 1 && (
            <Pager page={h.page} pages={pages} onPage={go} label="History pages" className="border-t border-line px-5 py-2">
              <span className="text-[13px] text-ink-3 tabular-nums">
                {(h.page - 1) * h.pageSize + 1}–{(h.page - 1) * h.pageSize + h.items.length} of {h.total}
              </span>
            </Pager>
          )}
        </>
      ) : term ? (
        <EmptyState title="Nothing matches">Try fewer words, or part of a file name.</EmptyState>
      ) : (
        <EmptyState title="Nothing imported yet" />
      )}
    </Card>
  );
}

/** What became of the imports that several at once did not do (`Outcomes` in ingest/service.ts). */
interface Outcomes {
  skipped: { id: string; reasons: string[] }[];
  failed: { id: string; fileName: string; error: string }[];
}

const needALook = (r: Outcomes) => (r.skipped.length ? `, ${r.skipped.length} ${r.skipped.length === 1 ? 'needs' : 'need'} a look` : '');

/** Imports that failed when several were done at once, and why. */
function NotDone({ title, failed }: { title: string; failed: Outcomes['failed'] }) {
  const demoText = useDemoText();
  if (!failed.length) return null;
  return (
    <Callout tone="bad" className="mx-5 mb-3" title={title}>
      <ul className="list-disc pl-4">
        {failed.map((f) => (
          <li key={f.id}>
            <Link to={`/import/${f.id}`} className="text-accent hover:underline">
              {f.fileName}
            </Link>
            : <PrivateText>{demoText(f.error)}</PrivateText>
          </li>
        ))}
      </ul>
    </Callout>
  );
}

export default function Import() {
  const q = useApi<ImportListResponse>(['imports'], '/imports', { refetchInterval: 5000 });
  const waiting = useFirstTry(q);
  const { data } = useAppData();
  const toast = useToast();
  const commitReady = useApiMutation(() => api<{ committed: string[]; dismissed: string[] } & Outcomes>('/imports/commit-ready', { method: 'POST' }), {
    onSuccess: (r) =>
      toast({
        tone: r.failed.length ? 'bad' : 'good',
        text: `${plural(r.committed.length, 'import')} committed${r.dismissed.length ? `, ${plural(r.dismissed.length, 'file')} with nothing new filed` : ''}${needALook(r)}${r.failed.length ? `, ${r.failed.length} could not be committed` : ''}`,
      }),
    onError: () => undefined,
  });
  // Said until they are tried again: which could not be committed, and why. Each still waits below.
  const still = (f: { id: string }) => q.data?.pending.some((p) => p.id === f.id);
  const failed = commitReady.data?.failed.filter(still) ?? [];
  const dismissAll = useApiMutation(() => api<{ dismissed: string[] } & Outcomes>('/imports/dismiss-nothing-new', { method: 'POST' }), {
    onSuccess: (r) => toast({ tone: r.failed.length ? 'bad' : 'good', text: `${plural(r.dismissed.length, 'file')} with nothing new filed with your documents${needALook(r)}${r.failed.length ? `, ${r.failed.length} could not be filed` : ''}` }),
    onError: () => undefined,
  });
  const notFiled = dismissAll.data?.failed.filter(still) ?? [];
  const pending = q.data?.pending ?? [];
  const ready = pending.filter((p) => p.readiness?.ready).length;
  const nothingNew = pending.filter((p) => p.status === 'review' && p.nothingNew).length;
  const header = <PageHeader title="Import" subtitle="Statements, exports and screenshots in; reviewed data out" />;
  // What waits for you comes before the rest: drawn after it, it would push all of it down.
  if (waiting)
    return (
      <div>
        {header}
        <div className="flex flex-col gap-5">
          <DropZone />
          <EngineLine />
          <Loading />
        </div>
      </div>
    );
  return (
    <div>
      {header}
      <div className="flex flex-col gap-5">
        <DropZone />
        <EngineLine />
        {failedToLoad(q) && (
          <Card title="Waiting for you">
            <LoadState query={q} what="what is waiting for you" />
          </Card>
        )}
        <StaleNote query={q} />
        {pending.length > 0 && (
          <Card
            title="Waiting for you"
            padded={false}
            actions={
              ready > 1 || nothingNew > 1 || (ready > 0 && nothingNew > 0) ? (
                <div className="flex flex-wrap justify-end gap-2">
                  {nothingNew > 1 && (
                    <Button size="sm" icon={<Archive className="size-3.5" />} loading={dismissAll.isPending} onClick={() => dismissAll.mutate(undefined)}>
                      Dismiss {nothingNew} with nothing new
                    </Button>
                  )}
                  {(ready > 1 || (ready > 0 && nothingNew > 0)) && (
                    <Button size="sm" variant="primary" loading={commitReady.isPending} onClick={() => commitReady.mutate(undefined)}>
                      {nothingNew > 0 ? `Commit ${ready} ready & file ${nothingNew}` : `Commit all ready (${ready})`}
                    </Button>
                  )}
                </div>
              ) : undefined
            }
          >
            <NotDone title={`${plural(failed.length, 'import')} could not be committed`} failed={failed} />
            <NotDone title={`${plural(notFiled.length, 'file')} could not be filed`} failed={notFiled} />
            {(commitReady.error ?? dismissAll.error) && (
              <Callout tone="bad" className="mx-5 mb-3" title={commitReady.error ? 'Not every import was committed' : 'Not every file was filed'}>
                {(commitReady.error ?? dismissAll.error)!.message} What is still waiting is below.
              </Callout>
            )}
            <ul className="divide-y divide-line border-t border-line">
              {pending.map((p) => (
                <QueueItem key={p.id} p={p} />
              ))}
            </ul>
          </Card>
        )}
        <ProposalQueue />
        <CaptureList />
        <Monthly />
        <Callout tone="neutral" title="Inbox folder" action={<FolderInput className="size-5 text-ink-3" />}>
          Files saved into <code className="rounded bg-panel px-1">{data.inboxDir}</code> are imported automatically. Point a Syncthing or cloud-sync folder that your phone saves screenshots to at it, and your monthly screenshots arrive here on their own.
        </Callout>
        <History />
        <OlderReadings />
      </div>
    </div>
  );
}
