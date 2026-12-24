// A company's Ask tab (docs/ARCHITECTURE.md, "Company Ask"): questions about one company, answered from its
// own books with tools of its own. It is not Ask, which is about your money: it calls only the company's own
// routes, and lists only the conversations kept under this company. An answer is an inference: the figures
// in it the app found in what its tools gave back are marked computed, and anything else is the model's own.
// Privacy mode hides all of what was asked and said, as on the Ask page, not only its amounts: an answer may
// give one as "48,000", or a name, in words of its own.

import { ArrowLeft, ChevronRight, CircleStop, MessageCircleQuestion, Send, Trash2 } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { CompanyAskConversation, CompanyAskListResponse } from '../../shared/api';
import type { AskAnswer, AskFigure, AskModel, AskTurn } from '../../shared/ask';
import { api, useApi, useApiMutation } from '../lib/api';
import { plural, timeAgo } from '../lib/format';
import { Badge, Button, Callout, Card, EmptyState, ErrorNote, Loading, Select, StatusBadge, Textarea, useToast } from './ui';

export const COMPANY_ASK_BANNER = 'Asks only about this company’s books — personal accounts and other companies are never visible here.';

const TURN_STATUS: Record<AskTurn['status'], { status: 'good' | 'warn' | 'bad' | 'pending'; label: string }> = {
  queued: { status: 'pending', label: 'Waiting' },
  running: { status: 'pending', label: 'Answering' },
  answered: { status: 'good', label: 'Answered' },
  failed: { status: 'bad', label: 'Failed' },
  cancelled: { status: 'warn', label: 'Stopped' },
};
const settled = (t: AskTurn) => t.status !== 'queued' && t.status !== 'running';

/** The caveat the app adds when an amount is in no tool's result (src/server/company-ask.ts, `answerOf`), whether in the answer's words or its list. */
export const isMadeUp = (caveat: string): boolean => /^(One figure is|\d+ figures are) not in what the app gave the model\b/.test(caveat);

/** The list's own entry for a model: by its id, else (the one Settings gives, whose id is its own) by what it is. */
const optionOf = (list: CompanyAskListResponse | undefined, m: AskModel) => list?.models.find((x) => x.id === m.id) ?? list?.models.find((x) => x.engine === m.engine && (x.id === `${m.engine}:${m.model}` || (m.engine === 'inference' ? x.id === (m.thinking ? 'local-thinking' : 'local-quick') && m.model === 'fast-chat' : x.id === `claude-${m.model}`)));
/** The model by its own name, without what the list to choose from says after it. */
const modelName = (list: CompanyAskListResponse | undefined, m: AskModel): string => optionOf(list, m)?.label.replace(/ \(.*\)$/, '') ?? m.model;

// ─── Asking ──────────────────────────────────────────────────────────────────────────────────────────

function Composer({ companyId, list, conversationId, placeholder, onAsked }: { companyId: string; list: CompanyAskListResponse; conversationId?: string; placeholder: string; onAsked?: (c: CompanyAskConversation) => void }) {
  const [text, setText] = useState('');
  const [model, setModel] = useState('');
  const modelId = useId();
  // The default is the task's own in Settings; one is named only when you choose it.
  const chosen = model ? list.models.find((m) => m.id === model) : optionOf(list, list.defaultModel);
  const send = useApiMutation((question: string) => api<CompanyAskConversation>(`/company-books/${companyId}/ask`, { body: { question, ...(conversationId ? { conversationId } : {}), ...(model ? { model } : {}) } }), {
    onSuccess: (c) => {
      setText('');
      onAsked?.(c);
    },
  });
  const question = text.trim();
  const submit = () => {
    if (question.length >= 3 && !send.isPending) send.mutate(question);
  };
  const external = chosen?.locality === 'external';
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        rows={2}
        maxLength={2000}
        placeholder={placeholder}
        aria-label={conversationId ? 'A follow-up question' : 'Your question about the company'}
        className="sensitive resize-y"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-2">
          <label htmlFor={modelId} className="shrink-0 text-[13px] text-ink-3">
            Model
          </label>
          <Select id={modelId} value={model} onChange={(e) => setModel(e.target.value)} className="min-w-0 sm:max-w-sm">
            <option value="">{`${modelName(list, list.defaultModel)} (from Settings)`}</option>
            {list.models.map((m) => (
              <option key={m.id} value={m.id} disabled={!m.available}>
                {m.label}
                {m.available ? '' : `: ${m.why ?? 'not available'}`}
              </option>
            ))}
          </Select>
        </div>
        <Button type="submit" variant="primary" icon={<Send className="size-4" aria-hidden />} loading={send.isPending} disabled={question.length < 3} className="ml-auto">
          Ask
        </Button>
      </div>
      <p className="text-xs text-ink-3">
        {external ? `What it looks up in the company’s books ${chosen?.available ? 'goes' : 'would go'} to ${chosen?.destination ?? 'an outside provider'}.` : chosen?.locality === 'local' ? 'Answered on your own machines: nothing leaves them.' : 'Settings → Models decides where it is answered.'} Up to {plural(list.maxToolCalls, 'look-up')} a question.
        {list.busy > 0 && ` ${plural(list.busy, 'question')} being answered or waiting: yours goes after.`}
      </p>
      {chosen && !chosen.available && !model && (
        <Callout tone="warn">
          {modelName(list, list.defaultModel)} cannot answer now{chosen.why ? `: ${chosen.why}` : '.'} Choose another model above, or in{' '}
          <Link to="/settings#extraction" className="text-accent underline underline-offset-2">
            Settings → Models
          </Link>
          .
        </Callout>
      )}
      {send.error && <Callout tone="bad">{send.error.message}</Callout>}
    </form>
  );
}

// ─── A question and its answer ───────────────────────────────────────────────────────────────────────

/** What it is doing now, while it runs. */
function LiveLine({ t }: { t: AskTurn }) {
  const l = t.live;
  const what = !l ? 'Starting…' : l.phase === 'waiting' ? `Waiting for the model: ${l.waiting ?? 'it is busy'}` : l.phase === 'reading' ? 'Reading the question and what it has found…' : l.phase === 'thinking' ? 'Thinking…' : l.phase === 'looking' ? `Looking: ${l.text ?? ''}` : 'Writing the answer…';
  return (
    <div className="flex items-start gap-2 text-[13px] text-ink-2" role="status">
      <StatusBadge status="pending">Answering</StatusBadge>
      <span className="sensitive min-w-0 flex-1 [overflow-wrap:anywhere]">{what}</span>
    </div>
  );
}

/** What it looked up, step by step, folded away once it is answered. */
function Steps({ t }: { t: AskTurn }) {
  if (!t.steps.length) return null;
  return (
    <details open={!settled(t)} className="text-[13px]">
      <summary className="cursor-pointer font-medium text-ink-2">What it looked up ({t.steps.length})</summary>
      <ol className="mt-2 flex flex-col gap-2 border-l-2 border-line pl-3">
        {t.steps.map((s) => (
          <li key={s.n} className="[overflow-wrap:anywhere] text-ink-2">
            <span className="text-ink-3 tabular-nums">{s.n}. </span>
            <span className="sensitive">{s.why}</span>
            {s.error ? (
              <div className="text-bad-ink">
                Failed: <span className="sensitive">{s.error}</span>
              </div>
            ) : (
              <div className="text-ink-3">
                <span className="sensitive">{s.summary}</span>
                {s.href && (
                  <>
                    {' '}
                    <Link to={s.href} className="text-accent underline underline-offset-2">
                      Check it
                    </Link>
                  </>
                )}
              </div>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

function FigureRow({ f }: { f: AskFigure }) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="sensitive min-w-0 [overflow-wrap:anywhere] text-ink-2">
        {f.label}: <span className="font-medium text-ink tabular-nums">{f.value}</span>
      </span>
      {f.computed ? <StatusBadge status="good">Computed</StatusBadge> : <StatusBadge status="warn">Model’s own</StatusBadge>}
      {f.computed && f.href && (
        <Link to={f.href} className="text-xs text-accent underline underline-offset-2">
          Check it{f.step ? ` (step ${f.step})` : ''}
        </Link>
      )}
    </li>
  );
}

/** An answer: its words, where each figure is from, and a warning when one is in nothing the app gave. */
export function CompanyAnswer({ a }: { a: AskAnswer }) {
  const madeUp = a.caveats.filter(isMadeUp);
  const caveats = a.caveats.filter((c) => !isMadeUp(c));
  return (
    <div className="flex flex-col gap-3">
      {a.cannotAnswer && <Callout tone="neutral" title="It could not answer from the company’s books" />}
      <p className="sensitive max-w-[65ch] text-sm [overflow-wrap:anywhere] whitespace-pre-line text-ink">{a.answer}</p>
      {madeUp.map((c) => (
        <Callout key={c} tone="warn" title="Check this answer">
          <span className="sensitive">{c}</span>
        </Callout>
      ))}
      {a.figures.length > 0 && (
        <ul className="flex flex-col gap-1.5 text-[13px]" aria-label="Its figures, and where each is from">
          {a.figures.map((f, i) => (
            <FigureRow key={i} f={f} />
          ))}
        </ul>
      )}
      {caveats.length > 0 && <p className="sensitive max-w-[65ch] text-[13px] text-ink-3">{caveats.join(' ')}</p>}
    </div>
  );
}

function TurnCard({ companyId, conversationId, t, list }: { companyId: string; conversationId: string; t: AskTurn; list: CompanyAskListResponse | undefined }) {
  const toast = useToast();
  const stop = useApiMutation(() => api(`/company-books/${companyId}/ask/${conversationId}/cancel`, { body: { turnId: t.id } }), { onError: (e) => toast({ tone: 'bad', text: e.message }) });
  const option = optionOf(list, t.model);
  return (
    <Card>
      <article className="flex flex-col gap-3" aria-label="A question and its answer">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 className="sensitive min-w-0 flex-[1_1_16rem] text-sm font-semibold [overflow-wrap:anywhere] whitespace-pre-line text-ink">{t.question}</h2>
          {!settled(t) && (
            <Button size="sm" variant="danger" icon={<CircleStop className="size-3.5" aria-hidden />} loading={stop.isPending} disabled={stop.isSuccess} onClick={() => stop.mutate(undefined)}>
              {t.status === 'queued' ? 'Take back' : 'Stop'}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
          <Badge tone="neutral">
            {t.fellBack ? 'Fallback model' : modelName(list, t.model)}
            {!t.fellBack && option?.destination ? `, ${option.destination}` : ''}
          </Badge>
          {t.answer && <span>Inferred, {t.answer.confidence} confidence{t.answer.modelConfidence ? ` (lowered from ${t.answer.modelConfidence})` : ''}</span>}
          {(t.status === 'failed' || t.status === 'cancelled') && <StatusBadge status={TURN_STATUS[t.status].status}>{TURN_STATUS[t.status].label}</StatusBadge>}
          <span>Asked {timeAgo(t.askedAt)}</span>
        </div>
        {t.fellBack && <Callout tone="warn">The model chosen could not answer (<span className="sensitive">{t.fellBack}</span>). Another answered instead, as Settings → Models allows.</Callout>}
        {t.status === 'queued' && (
          <p className="text-[13px] text-ink-3" role="status">
            Waiting for the question before it to be answered.
          </p>
        )}
        {t.status === 'running' && <LiveLine t={t} />}
        {(t.status === 'failed' || t.status === 'cancelled') && t.error && (
          <Callout tone={t.status === 'failed' ? 'bad' : 'neutral'}>
            <span className="sensitive">{t.error}</span>
          </Callout>
        )}
        {t.answer && <CompanyAnswer a={t.answer} />}
        <Steps t={t} />
      </article>
    </Card>
  );
}

// ─── A conversation, and the list of them ────────────────────────────────────────────────────────────

const askPath = (companyId: string) => `/company/${companyId}/ask`;

/** How long until a conversation is read again: until its last question is answered or stopped, and never once it could not be read, which is said and left. */
export const pollFor = (c: Pick<CompanyAskConversation, 'turns'> | undefined, error: unknown): number | false => (error || c?.turns.every(settled) ? false : 2000);

function Conversation({ companyId, id, list }: { companyId: string; id: string; list: CompanyAskListResponse }) {
  const navigate = useNavigate();
  const toast = useToast();
  const q = useApi<CompanyAskConversation>(['company-ask', companyId, id], `/company-books/${companyId}/ask/${encodeURIComponent(id)}`, {
    refetchInterval: pollFor,
  });
  const hide = useApiMutation(() => api(`/company-books/${companyId}/ask/${encodeURIComponent(id)}`, { method: 'DELETE' }), {
    onSuccess: () => void navigate(askPath(companyId)),
    onError: (e) => toast({ tone: 'bad', text: `The conversation is still in the list. ${e.message}` }),
  });
  const back = (
    <Link to={askPath(companyId)} className="inline-flex items-center gap-1 text-[13px] text-accent hover:underline">
      <ArrowLeft className="size-3.5" aria-hidden /> All questions
    </Link>
  );
  if (q.error)
    return (
      <div className="flex flex-col gap-4">
        {back}
        <ErrorNote error={q.error} />
        {/* One that is not there never will be; anything else may pass. */}
        {q.error.status !== 404 && (
          <div>
            <Button size="sm" loading={q.isFetching} onClick={() => void q.refetch()}>
              Try again
            </Button>
          </div>
        )}
      </div>
    );
  const c = q.data;
  // Never shown under another company, whatever the address says.
  if (!c || c.companyId !== companyId || c.id !== id) return <Loading />;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {back}
        {!c.hidden && (
          <Button size="sm" variant="ghost" icon={<Trash2 className="size-3.5" aria-hidden />} loading={hide.isPending} onClick={() => confirm(`Hide this conversation? It leaves the list now, and is deleted once it is ${list.retentionDays} days old.`) && hide.mutate(undefined)}>
            Hide conversation
          </Button>
        )}
      </div>
      {c.hidden && <Callout tone="neutral">Hidden {timeAgo(c.hidden.at)}: it is off the list. Asking a follow-up puts it back.</Callout>}
      {c.turns.map((t) => (
        <TurnCard key={t.id} companyId={companyId} conversationId={c.id} t={t} list={list} />
      ))}
      <Card>
        <Composer companyId={companyId} list={list} conversationId={c.id} placeholder="A follow-up: and the year before?" />
      </Card>
    </div>
  );
}

function Conversations({ companyId, list }: { companyId: string; list: CompanyAskListResponse }): ReactNode {
  return (
    <Card title="Questions asked" description={`About ${list.company.name} alone. Kept for ${list.retentionDays} days on this machine, never in your data.`} padded={false}>
      {list.conversations.length === 0 ? (
        <div className="border-t border-line p-5">
          <EmptyState compact title="No questions yet">
            Each one is kept here with what it looked up.
          </EmptyState>
        </div>
      ) : (
        <ul className="divide-y divide-line border-t border-line">
          {list.conversations.map((c) => (
            <li key={c.id}>
              <Link to={`${askPath(companyId)}#${c.id}`} className="flex items-start gap-3 px-5 py-3 hover:bg-panel-2">
                <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="sensitive block text-sm [overflow-wrap:anywhere] text-ink">{c.title}</span>
                  {c.lastAnswer && <span className="sensitive mt-0.5 line-clamp-2 block text-[13px] text-ink-3">{c.lastAnswer}</span>}
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-3">
                    <span>{timeAgo(c.updatedAt)}</span>
                    <span>{plural(c.turns, 'question')}</span>
                    {c.status !== 'answered' && <StatusBadge status={TURN_STATUS[c.status].status}>{TURN_STATUS[c.status].label}</StatusBadge>}
                  </span>
                </span>
                <ChevronRight className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const EXAMPLES = ['What is due next, and by when?', 'How much is owed on the director’s loan?', 'What were the biggest costs this year?', 'Why is the next VAT return not ready?'];

/** The Ask tab: `#cconv_…` in the address opens a conversation, so back leaves it. */
export function CompanyAskTab({ companyId, companyName }: { companyId: string; companyName: string }) {
  const { hash } = useLocation();
  const navigate = useNavigate();
  const id = /^#(cconv_[\w-]+)$/.exec(hash)?.[1];
  const q = useApi<CompanyAskListResponse>(['company-ask', companyId], `/company-books/${companyId}/ask`, { refetchInterval: (d) => (d?.busy ? 4000 : false) });
  // A new conversation opens at its top, not where the list was scrolled to.
  useEffect(() => {
    if (id) window.scrollTo({ top: 0 });
  }, [id]);
  if (q.error) return <ErrorNote error={q.error} />;
  const list = q.data;
  if (!list || list.company.id !== companyId) return <Loading />;
  return (
    <div className="flex flex-col gap-5">
      <Callout tone="neutral">{COMPANY_ASK_BANNER}</Callout>
      {id ? (
        <Conversation key={id} companyId={companyId} id={id} list={list} />
      ) : (
        <>
          <Card title={`Ask about ${companyName}`} description="It looks things up in the books step by step, and every sum is the app’s. An answer is an inference: check it before you act on it.">
            <Composer companyId={companyId} list={list} placeholder={EXAMPLES[0]!} onAsked={(c) => void navigate(`${askPath(companyId)}#${c.id}`)} />
            <p className="mt-3 text-xs text-ink-3">For example: {EXAMPLES.slice(1).join(' ')}</p>
          </Card>
          <Conversations companyId={companyId} list={list} />
        </>
      )}
    </div>
  );
}
