// One import, to check against its document before anything is recorded: what was read beside the
// original, each account's rows and balance, and what else it holds. Its parts are components of
// their own (ReviewSection, ReviewRows, ReviewCards, DocumentViewer, ReadDocument); the bigger ones
// that few documents need (CsvMapping, review/) are loaded when one does.

import { Archive, ArrowLeft, ArrowRight, CopyCheck, FileText, Pencil, Sparkles, Trash2, TriangleAlert } from 'lucide-react';
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useLocation, useNavigate, useParams } from 'react-router';
import type { ImportListResponse, ImportView, NothingNewView } from '../../shared/api';
import { coveredSpans } from '../../shared/coverage';
import { formatDate } from '../../shared/dates';
import { fieldsInWords } from '../../shared/detail';
import { isInferenceAlias, isModelEngine } from '../../shared/enums';
import type { Draft, DraftSection, DraftTransaction, ImportRecord } from '../../shared/schema';
import { DiscardDialog } from '../components/DiscardImport';
import { DocumentViewer, OpenFile, useDocumentPages, type LookAt } from '../components/DocumentViewer';
import { NotInDemo } from '../components/NotInDemo';
import { LazyPart, type Hold } from '../components/LazyPart';
import { PrintedValues } from '../components/PrintedValues';
import { PrivateText } from '../components/Private';
import { ReadAgainCard } from '../components/ReadAgain';
import { ReadAgainMenu, Reading, readsLocally, ReadWithOther } from '../components/ReadDocument';
import { EarnedEditor, FiguresEditor, JobsEditor } from '../components/ReviewCards';
import type { Linking } from '../components/ReviewRows';
import { ReviewSection } from '../components/ReviewSection';
import { SessionsLink } from '../components/SessionsLink';
import { SheetReadAs } from '../components/SheetReadAs';
import { Badge, Button, Callout, Drawer, failedToLoad, IconButton, Input, Kbd, KeyValue, LoadState, Money, NumberFields, StaleNote, useMediaQuery, useNumberSlips, useToast, Verbatim } from '../components/ui';
import { api, useApi, useApiMutation, type DraftHints, type SourceHints } from '../lib/api';
import { useArmed } from '../lib/arrival';
import { useAppData, usePublicDemo } from '../lib/data';
import { useDemoText } from '../lib/system';
import { cn, money, plural } from '../lib/format';
import { lookFor, nextWaiting, tickedTotals } from '../lib/review-rows';
import { choose, chosen as accountChecked, edit, editSection, EMPTY_REVIEW, isChecking, isDirty, keepMine, keptByServer, load, notChecked, receive, savedAs, type ReviewState } from '../lib/review-state';
import { importStatus } from './Import';

const CsvMapping = lazy(() => import('../components/CsvMapping').then((m) => ({ default: m.CsvMapping })));
const PayslipEditor = lazy(() => import('../components/review/PayslipEditor'));
const HmrcEditor = lazy(() => import('../components/review/HmrcEditor'));
const AgreementsEditor = lazy(() => import('../components/review/AgreementsEditor'));

type Rec = ImportView;

/** What the import committed just before this one hands on, in the address's state. */
interface ArrivedState {
  arrived?: { committed: string; byKey: boolean };
}

/**
 * An import the reader understood that adds nothing: a view of what is already recorded, or of
 * what another upload has. Said plainly, with the reason, and put away in one click.
 */
function NothingNewPanel({ nothingNew, onDismiss, dismissing, error }: { nothingNew: NothingNewView; onDismiss: () => void; dismissing: boolean; error?: Error | null }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-panel px-4 py-4">
      <div className="flex items-start gap-3">
        <CopyCheck className="mt-0.5 size-5 shrink-0 text-ink-3" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ink">Nothing new here</div>
          <p className="mt-0.5 text-[13px] text-ink-2"><PrivateText>{nothingNew.reason}</PrivateText></p>
          {nothingNew.coveredBy.length > 0 && (
            <p className="mt-1.5 text-[13px] text-ink-3">
              Waiting beside it:{' '}
              {nothingNew.coveredBy.map((c, i) => (
                <span key={c.id}>
                  {i > 0 && ', '}
                  <Link to={`/import/${c.id}`} className="text-accent hover:underline">
                    {c.fileName}
                  </Link>
                </span>
              ))}
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3">
        <Button variant="primary" size="sm" icon={<Archive className="size-3.5" />} loading={dismissing} onClick={onDismiss}>
          Dismiss
        </Button>
        <span className="min-w-0 flex-1 text-[13px] text-ink-3">Files it with your documents and records nothing from it.</span>
        {error && <span role="alert" className="w-full text-[13px] text-bad-ink">{error.message}</span>}
      </div>
    </div>
  );
}

/** How the figures were checked: by the document's own arithmetic, or by a second reading. */
function VerificationNote({ rec }: { rec: Rec }) {
  const demoText = useDemoText();
  const v = rec.extraction.verification;
  // One of HMRC's pages: read from its own text on this machine, the same way every time.
  if (rec.extraction.engine === 'govuk') {
    return (
      <Callout tone={rec.draft?.confidence === 'high' ? 'good' : 'warn'} title="One of HMRC’s pages, read from its own text on this machine">
        {rec.draft?.confidence === 'high' ? 'No agent was used. Where the page prints a total, the rows add up to it.' : 'No agent was used, but something on it did not add up: check the notes and the page.'}
      </Callout>
    );
  }
  if (!v) return null;
  const first = shortName(v.firstModel);
  const second = v.secondModel ? shortName(v.secondModel) : undefined;
  if (v.method === 'checks') {
    return (
      <Callout tone="good" title={`Read by ${first}; the document’s own figures confirm it`}>
        {rec.draft?.documentType === 'timesheet' ? 'Each month’s pay is on its sheet, to the penny, and every sheet with pay on it was read.' : 'The balances, totals or holdings on the document add up with what was read.'}
      </Callout>
    );
  }
  // Nothing found is a reading like any other: both readers found nothing to record.
  if (!rec.draft?.sections.length && !rec.draft?.figures.length && second && !v.error && !v.disagreements.length) {
    return (
      <Callout tone="good" title={`Read twice: ${first} and ${second} both found nothing to record`}>
        A document with nothing to record is read by a second model before it is believed.
      </Callout>
    );
  }
  if (v.error) {
    return (
      <Callout tone="warn" title={`Read by ${first}; the second reading failed`}>
        <PrivateText>{demoText(v.error)}</PrivateText>. Check every figure against the document.
      </Callout>
    );
  }
  return (
    <Callout tone={v.disagreements.length ? 'warn' : 'good'} title={v.disagreements.length ? `Read twice: ${first} and ${second} disagreed on ${plural(v.disagreements.length, 'figure')}` : `Read twice: ${first} and ${second} agreed on every figure`}>
      <div className="text-ink-2">Why it was read twice: {v.reasons.slice(0, 3).join('; ')}{v.reasons.length > 3 ? '…' : ''}.</div>
      {v.byClaude && <div className="mt-1 text-ink-2">Both readings by the local model failed a check, so Claude read it too (Settings → Models lets checking fall back to Claude); its reading is the second one here.</div>}
      {v.disagreements.length > 0 && (
        <>
          <div className="mt-1 text-ink-2">{v.kept === 'second' ? second : first}’s reading is shown; the rows they differed on are marked below.</div>
          <ul className="sensitive mt-1 list-disc pl-4 text-ink-3">
            {v.disagreements.slice(0, 8).map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </>
      )}
    </Callout>
  );
}

const shortName = (model: string) => {
  const m = /(opus|sonnet|haiku|fable)/i.exec(model);
  if (m) return m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase();
  const gemini = /^gemini-([0-9.]+)-([a-z]+)/i.exec(model);
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2]!.charAt(0).toUpperCase() + gemini[2]!.slice(1).toLowerCase()}`;
  const gpt = /^(gpt-[0-9.]+)(?:-([a-z0-9]+))?/i.exec(model);
  if (gpt) return `${gpt[1]!.toUpperCase()}${gpt[2] ? ` ${gpt[2].charAt(0).toUpperCase() + gpt[2].slice(1)}` : ''}`;
  // The local model, by its alias: "vision-extract" or "vision-extract, thinking".
  const [alias, thinking] = model.split(', ');
  return isInferenceAlias(alias) ? `the local model${alias === 'vision-extract' ? '' : ` (${alias})`}${thinking ? ', thinking' : ''}` : model;
};


/**
 * A committed import's name, to find it by in History, with its file name under it. You can give
 * your own (Claude never replaces it) or take it away, or, with naming imports on, have the agent
 * name this one now (the `label-imports` job, for this import alone).
 */
function ImportName({ rec }: { rec: Rec }) {
  const toast = useToast();
  const { data } = useAppData();
  const publicDemo = usePublicDemo();
  const [editing, setEditing] = useState<string | undefined>();
  const save = useApiMutation((text: string | null) => api(`/imports/${rec.id}/label`, { method: 'PUT', body: { text } }), {
    onSuccess: (_r, text) => {
      setEditing(undefined);
      toast({ tone: 'good', text: text ? 'Name saved' : 'Name taken away' });
    },
  });
  // The page asks for the import every few seconds: the name shows once the job gives it.
  const name = useApiMutation(() => api<{ existing?: true }>('/jobs', { method: 'POST', body: { kind: 'label-imports', params: { importIds: [rec.id] } } }), {
    onSuccess: (job) => {
      if (!job.existing) toast({ tone: 'good', text: 'The agent is naming it' });
    },
  });
  const label = rec.label;
  if (editing !== undefined) {
    return (
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (editing.trim()) save.mutate(editing.trim());
        }}
      >
        <Input value={editing} onChange={(e) => setEditing(e.target.value)} maxLength={120} autoFocus aria-label="Name" className="w-[min(28rem,80vw)]" />
        <Button size="sm" variant="primary" type="submit" loading={save.isPending} disabled={!editing.trim()}>
          Save
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(undefined)}>
          Cancel
        </Button>
      </form>
    );
  }
  return (
    <>
      <div className="flex min-w-0 items-center gap-1">
        <h1 className="line-clamp-2 text-[22px] font-semibold tracking-tight text-ink sm:truncate">{label?.text ?? rec.document.fileName}</h1>
        {!publicDemo && (
          <IconButton label="Rename" className="size-8 shrink-0" onClick={() => setEditing(label?.text ?? '')}>
            <Pencil className="size-3.5" />
          </IconButton>
        )}
        {!label && !publicDemo && data.settings.agents.labelImports && (
          <Button size="sm" variant="ghost" className="shrink-0" icon={<Sparkles className="size-3.5" />} loading={name.isPending} disabled={name.isSuccess} onClick={() => name.mutate(undefined)} title="The agent names it from what was read from it: its kind, provider, accounts and dates">
            {name.isSuccess ? 'Naming…' : 'Name it with the agent'}
          </Button>
        )}
      </div>
      {name.error && <div role="alert" className="mt-0.5 text-[13px] text-bad-ink">{name.error.message}</div>}
      {label && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[13px] text-ink-3">
          <span className="truncate">{rec.document.fileName}</span>
          <span>· {label.provenance.setBy === 'owner' ? 'your name for it' : 'named by the agent'}</span>
          {!publicDemo && (
            <button type="button" className="text-accent hover:underline" onClick={() => save.mutate(null)}>
              {label.provenance.setBy === 'owner' ? 'take your name away' : 'take the name away'}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/**
 * Asks before you leave with changes not saved: for another page here (another import, by a link on
 * this one, too), or by closing the tab. The answer is what to call once there is nothing to lose.
 */
function useUnsavedWarning(unsaved: boolean): () => void {
  const done = useRef(false);
  const blocker = useBlocker(useCallback(({ currentLocation, nextLocation }: { currentLocation: { pathname: string }; nextLocation: { pathname: string } }) => unsaved && !done.current && currentLocation.pathname !== nextLocation.pathname, [unsaved]));
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (confirm('You have changes to this import that are not saved. Leave without saving them?')) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  useEffect(() => {
    if (!unsaved) return;
    const ask = (e: BeforeUnloadEvent) => {
      if (!done.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [unsaved]);
  return useCallback(() => {
    done.current = true;
  }, []);
}

/** One page for each import: its draft, your changes and answers still on their way are never another's. */
export default function ReviewById() {
  const { id = '' } = useParams();
  return <NumberFields key={id}><Review id={id} /></NumberFields>;
}

/** How many of its figures are in the PDF's own text, of those looked for: one that is not may be misread. */
export function TextCheck({ checked, found }: NonNullable<DraftHints['textLayer']>) {
  if (!checked) return null;
  if (found >= checked) return <span>· {checked === 1 ? 'its figure is' : `all ${checked} figures are`} in the PDF’s own text</span>;
  return (
    <span className="inline-flex items-center gap-1 text-warn-ink">
      <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> {found} of {checked} figures are in the PDF’s own text
    </span>
  );
}

/** Before the import has loaded, there is no PDF of it to ask for. */
const NO_DOCUMENT = { id: '', document: { mediaType: '' } } as Pick<ImportView, 'id' | 'document'>;

function Review({ id }: { id: string }) {
  const { data } = useAppData();
  const publicDemo = usePublicDemo();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const demoText = useDemoText();
  // Opened after another was committed: what was, and a moment before anything here can be pressed.
  const [arrived] = useState(() => (location.state as ArrivedState | null)?.arrived);
  const armed = useArmed(Boolean(arrived));
  useEffect(() => {
    // A reload does not show the note again.
    if (location.state) void navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
  }, [location, navigate]);
  // On a laptop the rows have the page: side by side there, a description had 100px and broke mid-word.
  const beside = useMediaQuery('(min-width: 1440px)');
  const [showing, setShowing] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [look, setLook] = useState<LookAt | null>(null);
  const waiting = useApi<ImportListResponse>(['imports'], '/imports', { refetchInterval: 15_000 });
  const q = useApi<Rec>(['import', id], `/imports/${id}`, { refetchInterval: 4000 });
  const rereads = useApi<{ current: string }>(['rereads'], '/imports/rereads');
  // Never another import's answer, kept on screen while this one's is on its way.
  const rec = q.data?.id === id ? q.data : undefined;
  const [review, setReview] = useState<ReviewState>(EMPTY_REVIEW);
  const { draft } = review;
  const dirty = isDirty(review);
  const checking = isChecking(review);
  useEffect(() => {
    if (rec) setReview((s) => receive(s, rec));
  }, [rec]);
  const leave = useUnsavedWarning(dirty);
  const change = (fn: (d: Draft) => Draft) => setReview((s) => edit(s, fn));
  // The account chosen for a section last is the one whose answer counts (lib/review-state.ts).
  const requests = useRef(0);
  const moveTo = (section: DraftSection, target: DraftSection['target']) => {
    if (target.mode === 'skip' || rec?.status !== 'review') return setReview((s) => choose(s, section.key, target));
    const request = ++requests.current;
    const sent = { ...section, target };
    setReview((s) => choose(s, section.key, target, request));
    void api<DraftSection>(`/imports/${id}/sections/redraft`, { body: { importId: id, runId: review.readingId, section: sent } }).then(
      (answer) => setReview((s) => accountChecked(s, section.key, request, sent, answer)),
      (err: Error) => setReview((s) => notChecked(s, section.key, request, err.message)),
    );
  };
  /** What the server says of the account saved for a section, while that is still the one chosen. */
  const otherAccount = (s: DraftSection) => (JSON.stringify(rec?.draft?.sections.find((x) => x.key === s.key)?.target) === JSON.stringify(s.target) ? rec?.otherAccounts?.[s.key] : undefined);
  /** The draft as you have it, for the copy of this import, and the reading of it, you made it from. */
  const sent = () => ({ importId: id, revision: review.base?.revision ?? 0, runId: review.readingId, draft });
  const next = nextWaiting(waiting.data?.pending ?? [], id);
  const commit = useApiMutation((_v: { edits: number; onward: boolean; byKey: boolean; order: ImportListResponse['pending'] }) => api<ImportRecord>(`/imports/${id}/commit`, { body: sent() }), {
    onSuccess: (r, v) => {
      // Going on to the next, that page says what was committed.
      if (!v.onward || !next) toast({ tone: 'good', text: `Committed: ${r.result?.transactionsAdded ?? 0} transactions${r.result?.transactionsDetailed?.length ? `, details on ${plural(r.result.transactionsDetailed.length, 'recorded payment')}` : ''}${r.result?.balancesAdded ? ', balance' : ''}${r.result?.holdingsAdded ? ', holdings' : ''}` });
      leave();
      if (!v.onward) return void navigate('/import');
      const open = (now: ImportListResponse['pending']) => {
        const after = nextWaiting(v.order, id, now);
        void navigate(after ? `/import/${after.id}` : '/import', after ? { state: { arrived: { committed: r.label?.text ?? r.document.fileName, byKey: v.byKey } } satisfies ArrivedState } : {});
      };
      // Asked again: a while on one import, the others may have been read, committed or discarded.
      void api<ImportListResponse>('/imports').then((l) => open(l.pending), () => open(v.order));
    },
    // Rows another import recorded meanwhile are marked on the server's copy, which has your changes:
    // show that one. Refused for any other reason, your changes are only here, and stay.
    onError: (e, v) => {
      if (e.code === 'kept') setReview((s) => keptByServer(s, v.edits));
    },
  });
  const saveDraft = useApiMutation((_edits: number) => api<ImportRecord>(`/imports/${id}/draft`, { method: 'PUT', body: sent() }), {
    onSuccess: (r, edits) => setReview((s) => savedAs(s, r, edits)),
    onError: () => undefined,
  });
  const discard = useApiMutation(() => api(`/imports/${id}`, { method: 'DELETE' }), {
    onSuccess: () => {
      toast({ tone: 'neutral', text: `${rec?.document.fileName ?? 'Import'} discarded` });
      leave();
      void navigate('/import');
    },
    onError: () => undefined,
  });
  const dismiss = useApiMutation(() => api<ImportRecord>(`/imports/${id}/dismiss`, { body: { importId: id, ...(rec ? { revision: rec.revision ?? 0 } : {}) } }), {
    onSuccess: (r) => {
      toast({ tone: 'good', text: `${r.document.fileName} filed with your documents; nothing recorded` });
      leave();
      void navigate('/import');
    },
    onError: () => undefined,
  });
  // A filed document, back in review as an import of its own.
  const reopen = useApiMutation(() => api<ImportRecord>(`/imports/${id}/reopen`, { method: 'POST' }), {
    onSuccess: (r) => void navigate(`/import/${r.id}`),
  });
  const summary = useMemo(() => {
    if (!draft) return '';
    const n = draft.sections.filter((s) => s.target.mode !== 'skip').reduce((s, sec) => s + sec.transactions.filter((t) => t.include).length, 0);
    const b = draft.sections.filter((s) => s.target.mode !== 'skip' && s.recordBalance && s.balance !== undefined).length;
    const h = draft.sections.filter((s) => s.target.mode !== 'skip' && s.recordHoldings && s.holdings.length).length;
    const f = draft.figures.filter((x) => x.include && x.kind !== 'earned_pay').length;
    const w = draft.figures.filter((x) => x.include && x.kind === 'earned_pay').length;
    const d = draft.sections.filter((s) => s.target.mode === 'existing').reduce((s, sec) => s + sec.transactions.filter((t) => !t.include && t.adds?.include).length, 0);
    // A forecast with no balance (a State Pension forecast) is recorded as its income per year.
    const p = draft.sections.filter((s) => s.target.mode !== 'skip' && s.annualIncome !== undefined && s.balanceDate && !(s.recordBalance && s.balance !== undefined)).length;
    const r = (draft.hmrc ?? []).filter((x) => x.include).length;
    const ps = (draft.payslips ?? []).filter((x) => x.include).length;
    const ag = (draft.agreements ?? []).filter((x) => x.include).length;
    const used = new Set([...draft.figures, ...(draft.hmrc ?? []), ...(draft.payslips ?? [])].flatMap((x) => (x.include && x.jobKey ? [x.jobKey] : [])));
    const j = (draft.jobs ?? []).filter((x) => x.target.mode === 'new' && used.has(x.key)).length;
    return [n ? plural(n, 'transaction') : '', d ? `details on ${plural(d, 'recorded payment')}` : '', b ? plural(b, 'balance') : '', h ? 'holdings' : '', f ? plural(f, 'tax figure') : '', w ? `earned pay for ${plural(w, 'month')}` : '', p ? plural(p, 'pension forecast') : '', r ? plural(r, 'HMRC record') : '', ps ? `${plural(ps, 'payslip')} in full` : '', ag ? plural(ag, 'schedule') : '', j ? plural(j, 'new job') : ''].filter(Boolean).join(', ') || coveredSpans(draft).map((s) => `the days it covers (${s})${draft.sections.some((x) => x.target.mode !== 'skip' && !x.transactions.length && x.coversWhy) ? ', checked against its page as you commit' : ''}`).join(', ') || 'nothing';
  }, [draft]);

  const totals = useMemo(() => (draft ? tickedTotals(draft) : []), [draft]);
  // Parts still loading (LazyPart): nothing is committed before all that it records is on the page.
  const [unseen, setUnseen] = useState(0);
  const hold = useCallback<Hold>(() => {
    setUnseen((n) => n + 1);
    return () => setUnseen((n) => n - 1);
  }, []);
  const pages = useDocumentPages(rec ?? NO_DOCUMENT);
  const nothingNew = rec?.status === 'review' ? rec.nothingNew : undefined;
  // An amount typed that is no number commits nothing, by a button or the key: the field says what is wrong.
  const slips = useNumberSlips();
  const committable = Boolean(draft) && rec?.status === 'review' && (!nothingNew || dirty);
  const ready = committable && armed && !slips && unseen === 0 && !checking && review.newer === null && !commit.isPending && !commit.isSuccess;
  const send = (onward: boolean, byKey = false) => {
    if (ready) commit.mutate({ edits: review.edits, onward, byKey, order: waiting.data?.pending ?? [] });
  };
  // ⌘/Ctrl+Enter commits and goes on, from a field too (what is typed is in the draft already): once
  // for each press, so a key still held from the last import commits nothing here.
  const press = useRef(send);
  press.current = send;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.repeat || e.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      press.current(true, true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (failedToLoad(q) || !rec) return <LoadState query={q} what="this import" page="Import" />;
  // The hosted demo shows a document already recorded, as the source of its figures; it has nothing to review.
  if (publicDemo && rec.status !== 'committed') return <NotInDemo />;
  const onLook = pages
    ? (t: DraftTransaction & SourceHints) => {
        if (t.sourcePage === undefined) return;
        setLook({ page: t.sourcePage, find: lookFor(t), at: Date.now() });
        if (!beside) setShowing(true);
      }
    : undefined;
  const linking: Linking = {
    importId: rec.id,
    views: rec.links,
    overlaps: rec.overlaps,
    editable: rec.status === 'review',
    // The server keeps the links: take its rows' links into the draft here, keeping unsaved edits.
    onChanged: (r) => setReview((s) => receive(s, r)),
  };
  const committed = rec.status === 'committed';
  const filed = committed ? rec.result?.nothingNew : undefined;
  const hints = (draft ?? {}) as DraftHints;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        {!publicDemo && (
          <Link to="/import" className="inline-flex items-center gap-1 py-1 text-[13px] text-ink-3 hover:text-ink">
            <ArrowLeft className="size-4" aria-hidden /> Import
          </Link>
        )}
      </div>
      {arrived && (
        <div role="status" className="mb-4 flex items-start gap-2 rounded-lg bg-good-soft px-3.5 py-2.5 text-[13px] text-ink motion-safe:animate-[notice-in_200ms_ease-out]">
          <CopyCheck className="mt-0.5 size-4 shrink-0 text-good-ink" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-medium">Committed {arrived.committed}.</span> This is the next one waiting.
          </span>
        </div>
      )}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_20rem]">
          {committed ? <ImportName rec={rec} /> : <h1 className="line-clamp-2 text-[22px] font-semibold tracking-tight [overflow-wrap:anywhere] text-ink">{rec.document.fileName}</h1>}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink-3">
            {importStatus(rec)}
            {rec.extraction.engine && <span>read by {rec.extraction.engine === 'csv' ? `the CSV parser${rec.extraction.detail ? ` (${rec.extraction.detail})` : ''}` : rec.extraction.engine === 'govuk' ? 'the gov.uk page reader' : rec.extraction.engine === 'payslip' ? 'the payslip reader, on this machine' : rec.extraction.engine === 'inference' ? 'the local model, on this machine' : rec.extraction.engine}{rec.extraction.model ? ` · ${rec.extraction.model}` : ''}</span>}
            {rec.extraction.durationMs !== undefined && rec.extraction.durationMs >= 100 && <span>· {rec.extraction.durationMs >= 120_000 ? `${Math.round(rec.extraction.durationMs / 60_000)} min` : `${(rec.extraction.durationMs / 1000).toFixed(1)}s`}</span>}
            {rec.extraction.costUsd !== undefined && <span data-public="true">· ~${rec.extraction.costUsd.toFixed(3)}</span>}
            {(isModelEngine(rec.extraction.engine) || rec.status === 'processing' || rec.status === 'failed') && <SessionsLink of={rec.id}>{rec.status === 'processing' ? 'Watch the agent read it' : 'What the agent did'}</SessionsLink>}
            {draft?.confidence && (draft.confidence === 'low' ? <Badge tone="warn">low confidence</Badge> : <span>· {draft.confidence} confidence</span>)}
            {hints.textLayer && <TextCheck {...hints.textLayer} />}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!beside && (
            <Button size="sm" icon={<FileText className="size-3.5" />} onClick={() => setShowing(true)}>
              View document
            </Button>
          )}
          {!committed && (
            <>
              <ReadAgainMenu key={`${rec.runId ?? ''}`} rec={rec} />
              <Button variant="danger" size="sm" icon={<Trash2 className="size-3.5" />} onClick={() => setDiscarding(true)}>
                Discard
              </Button>
            </>
          )}
        </div>
      </div>
      <StaleNote query={q} className="mb-3" />
      {discard.error && !discarding && (
        <Callout tone="bad" className="mb-4" title="It was not discarded">
          {demoText(discard.error.message)}
        </Callout>
      )}
      <DiscardDialog fileName={rec.document.fileName} open={discarding} onOpenChange={setDiscarding} onDiscard={() => discard.mutate(undefined)} discarding={discard.isPending} error={discard.error} />
      {/* Below this width the document would push what was read from it off the screen: it opens over it. */}
      {!beside && (
        <Drawer open={showing} onOpenChange={setShowing} title={rec.document.fileName} actions={<OpenFile rec={rec} />} wide flush>
          <DocumentViewer rec={rec} look={look} bar={false} className="rounded-none border-0" />
        </Drawer>
      )}

      {(rec.status === 'processing' || rec.status === 'queued') && <Reading rec={rec} />}
      {rec.status === 'failed' && (
        <Callout tone="bad" title="Couldn’t read this file">
          <PrivateText>{demoText(rec.extraction.error)}</PrivateText>
          <div className="mt-1">Try reading it again, perhaps with another engine or model, or discard it.</div>
          {readsLocally(data.settings) && (
            <div className="mt-2">
              <ReadWithOther rec={rec} />
            </div>
          )}
        </Callout>
      )}
      {filed && (
        <Callout tone="neutral" title={`Filed ${rec.committedAt ? formatDate(rec.committedAt.slice(0, 10)) : ''}: nothing new`}>
          {filed} The document is kept with your other documents; nothing was recorded from it.
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={publicDemo} loading={reopen.isPending} onClick={() => reopen.mutate(undefined)}>
              Open it again
            </Button>
            <span className="text-[13px] text-ink-3">Drafted again from its reading as the app would draft it now, to find what it had no place for before. Nothing is read with Claude unless you ask.</span>
          </div>
          {reopen.error && <div role="alert" className="mt-1 text-[13px] text-bad-ink">{reopen.error.message}</div>}
        </Callout>
      )}
      {committed && rec.result && !filed && (
        <Callout tone="good" title={`Committed ${rec.committedAt ? formatDate(rec.committedAt.slice(0, 10)) : ''}`}>
          <KeyValue
            items={[
              ['Transactions added', `${rec.result.transactionsAdded} (${rec.result.transactionsSkipped} skipped)`],
              ...(rec.result.transactionsDetailed?.length
                ? [['Details added to recorded payments', <PrivateText>{rec.result.transactionsDetailed.map((t) => `${formatDate(t.date)} ${money(t.amount)} “${t.description}”: ${fieldsInWords(t.added)}`).join('; ')}</PrivateText>] as [string, React.ReactNode]]
                : []),
              ...(rec.result.transactionsRemoved?.length
                ? [['Recorded twice, taken away', <PrivateText>{rec.result.transactionsRemoved.map((t) => `${formatDate(t.date)} ${money(t.amount)} “${t.description}”`).join('; ')}</PrivateText>] as [string, React.ReactNode]]
                : []),
              ['Balances / holdings / figures', `${rec.result.balancesAdded} / ${rec.result.holdingsAdded} / ${rec.result.figuresAdded}`],
              ...(rec.draft && coveredSpans(rec.draft).length ? [['Days covered', coveredSpans(rec.draft).join('; ')] as [string, string]] : []),
              ['Accounts', rec.result.accountIds.map((a) => <Link key={a} to={`/accounts/${a}`} className="mr-2 text-accent hover:underline">{a}</Link>)],
              ['Transactions', <Link to={`/transactions?source=${rec.id}&period=all`} className="text-accent hover:underline">View what was imported</Link>],
            ]}
          />
        </Callout>
      )}

      {!publicDemo && committed && !filed && (isModelEngine(rec.extraction.engine) || (rec.extraction.engine === 'csv' && !/holdings export/.test(rec.extraction.detail ?? ''))) && (
        <div className="mt-4">
          <ReadAgainCard rec={rec} currentVersion={rereads.data?.current ?? null} />
        </div>
      )}
      {nothingNew && <NothingNewPanel nothingNew={nothingNew} onDismiss={() => dismiss.mutate(undefined)} dismissing={dismiss.isPending} error={dismiss.error} />}
      {(rec.status === 'review' || rec.status === 'needs_mapping' || committed || rec.status === 'failed') && (
        <div className={cn('mt-5', beside && 'grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-5')}>
          {beside && (
            <div className="sticky top-5 h-[calc(100dvh-40px)]">
              <DocumentViewer rec={rec} look={look} />
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-4">
            {(rec.status === 'needs_mapping' || rec.status === 'review') && /spreadsheet|ms-excel/.test(rec.document.mediaType) && <SheetReadAs rec={rec} />}
            {rec.status === 'needs_mapping' && rec.extraction.warnings.length > 0 && (
              <Callout tone="warn" title="While reading the document">
                <ul className="list-disc pl-4">
                  {rec.extraction.warnings.map((w) => (
                    <li key={w}><PrivateText>{w}</PrivateText></li>
                  ))}
                </ul>
              </Callout>
            )}
            {(rec.status === 'needs_mapping' || rec.status === 'review') && rec.mapping && (
              <LazyPart name="its columns" hold={hold}>
                <CsvMapping
                  key={rec.runId ?? ''}
                  rec={rec}
                  // The draft is made again from the new columns, replacing any unsaved changes.
                  onApplied={(r) => setReview((s) => load(s, r))}
                />
              </LazyPart>
            )}
            {review.newer && rec.status === 'review' && (
              <Callout tone="warn" title={review.newer === 'reading' ? 'It has been read again, and you have changes that are not saved' : 'It was changed elsewhere, and you have changes here that are not saved'}>
                {review.newer === 'reading' ? 'Below is the earlier reading, with your changes. Choose which to go on with before you save.' : 'Below is your copy. Choose which to go on with before you save.'}
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" onClick={() => setReview((s) => load(s, rec))}>
                    {review.newer === 'reading' ? 'Use the new reading' : 'Use the other copy'}
                  </Button>
                  <Button size="sm" onClick={() => setReview((s) => keepMine(s, rec))}>
                    Keep my changes
                  </Button>
                </div>
              </Callout>
            )}
            {draft && rec.draft && (
              <>
                <VerificationNote rec={rec} />
                {rec.extraction.warnings.length > 0 && (
                  <Callout tone="warn" title="While reading the document">
                    <ul className="list-disc pl-4">
                      {rec.extraction.warnings.map((w) => (
                        <li key={w}>
                          <PrivateText>{w}</PrivateText>
                        </li>
                      ))}
                    </ul>
                  </Callout>
                )}
                {draft.notes.length > 0 && (
                  <Callout tone="neutral" title="Notes from reading the document">
                    <ul className="list-disc pl-4">
                      {draft.notes.map((n) => (
                        <li key={n}>
                          <PrivateText>{n}</PrivateText>
                        </li>
                      ))}
                    </ul>
                  </Callout>
                )}
                {draft.sections.length === 0 && !draft.figures.length && !draft.hmrc?.length && !draft.agreements?.length && !nothingNew && !filed && (
                  <Callout tone="warn" title={hints.nothingRead ? 'Nothing could be read from it' : 'Nothing was found to record'}>
                    {draft.nothingToRecord ? `${draft.nothingToRecord} ` : ''}Check the document: if it does hold figures, read it again with another model; if not, discard it.
                  </Callout>
                )}
                {draft.sections.map((s, i) => (
                  <ReviewSection
                    key={s.key}
                    section={s}
                    index={i}
                    total={draft.sections.length}
                    latest={rec.createdAt.slice(0, 10)}
                    periodFromRows={draft.documentType === 'csv_export'}
                    linking={linking}
                    targeting={{ onTarget: (target) => moveTo(s, target), checking: s.key in review.checking, unchecked: review.unchecked[s.key], other: otherAccount(s) }}
                    onChange={(fn) => setReview((r) => editSection(r, s.key, fn))}
                    onLook={onLook}
                    focusFirst={i === 0 && Boolean(arrived?.byKey)}
                  />
                ))}
                <FiguresEditor
                  draft={draft}
                  onChange={change}
                />
                {draft.payslips?.length ? (
                  <LazyPart name="the payslip in full" hold={hold}>
                    <PayslipEditor draft={draft} onChange={change} />
                  </LazyPart>
                ) : null}
                <EarnedEditor
                  draft={draft}
                  onChange={change}
                />
                <JobsEditor
                  draft={draft}
                  onChange={change}
                />
                {draft.hmrc?.length ? (
                  <LazyPart name="HMRC’s records" hold={hold}>
                    <HmrcEditor draft={draft} onChange={change} />
                  </LazyPart>
                ) : null}
                {draft.agreements?.length ? (
                  <LazyPart name="its schedules" hold={hold}>
                    <AgreementsEditor draft={draft} onChange={change} />
                  </LazyPart>
                ) : null}
                <PrintedValues printed={rec.extraction.raw?.printed ?? []} later={rec.readAgain} />
                {draft.ocrText && (
                  <details className="rounded-xl border border-line bg-panel p-4">
                    <summary className="cursor-pointer text-[13px] font-medium text-ink-2">Recognised text (offline OCR)</summary>
                    {draft.candidates && (
                      <div className="mt-2 text-[13px] text-ink-3">
                        Amounts found: <span className="sensitive">{draft.candidates.amounts.slice(0, 20).map((a) => money(a)).join(', ')}</span>
                      </div>
                    )}
                    <Verbatim label="Recognised text" className="mt-2 max-h-80 text-ink-2">{draft.ocrText}</Verbatim>
                  </details>
                )}
                {committable && (
                  <div data-action-bar className="no-print sticky bottom-3 z-20 overflow-hidden rounded-xl border border-line bg-panel shadow-lg">
                    {!armed && <div aria-hidden className="absolute inset-x-0 top-0 h-0.5 origin-left bg-accent motion-safe:animate-[pause-fill_1200ms_linear_forwards]" />}
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
                      <div className="min-w-0 flex-[1_1_14rem] text-[13px] text-ink-2">
                        <div>
                          Will save <span className="font-semibold text-ink">{summary}</span>
                        </div>
                        {totals.map((t) => (
                          <div key={t.currency} className="text-xs text-ink-3">
                            {totals.length > 1 ? `${t.currency}: ` : 'Ticked rows: '}
                            {t.out > 0 && (
                              <>
                                <Money value={t.out} currency={t.currency} className="font-medium text-ink-2" /> out
                              </>
                            )}
                            {t.out > 0 && t.in > 0 && ' · '}
                            {t.in > 0 && (
                              <>
                                <Money value={t.in} currency={t.currency} className="font-medium text-ink-2" /> in
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {dirty && (
                          <Button size="sm" variant="ghost" saves loading={saveDraft.isPending} disabled={checking || review.newer !== null} onClick={() => saveDraft.mutate(review.edits)}>
                            Save for later
                          </Button>
                        )}
                        {next && (
                          <Button loading={commit.isPending && !commit.variables?.onward} disabled={!ready} onClick={() => send(false)}>
                            Commit
                          </Button>
                        )}
                        <Button variant="primary" loading={commit.isPending && (commit.variables?.onward || !next)} disabled={!ready} onClick={() => send(true)} title="⌘ or Ctrl + Enter">
                          {next ? 'Commit & next' : 'Commit'}
                          {next && <ArrowRight className="size-4" aria-hidden />}
                        </Button>
                      </div>
                    </div>
                    {(commit.error ?? saveDraft.error) && (
                      <div role="alert" className="border-t border-line bg-bad-soft px-4 py-2 text-[13px] text-ink">
                        <span className="font-medium">{commit.error ? 'Not committed: ' : 'Not saved: '}</span>
                        <PrivateText>{(commit.error ?? saveDraft.error)!.message}</PrivateText>
                      </div>
                    )}
                    <div className="hidden border-t border-line px-4 py-1.5 text-xs text-ink-3 pointer-fine:xl:block">
                      <Kbd>⌘</Kbd> or <Kbd>Ctrl</Kbd> + <Kbd>Enter</Kbd> {next ? `commits and opens ${next.document.fileName}` : 'commits'}
                    </div>
                  </div>
                )}
                {committed && !publicDemo && <p className="text-[13px] text-ink-3">This import is committed; edit the data from the account or transaction pages.</p>}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
