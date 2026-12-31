// Set aside (docs/FORMULAS.md §21): the Overview card and the transaction drawer's section. Both show
// nothing, and ask for nothing, without earmarks.json.

import { HandCoins, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import type { EarmarkFigures, EarmarksResponse } from '../../shared/api';
import type { EarmarkEffect, Transaction } from '../../shared/schema';
import { api, useApi, useApiMutation, type Json } from '../lib/api';
import { useAppData, usePublicDemo } from '../lib/data';
import { BY_WORDS, EFFECT_WORDS } from '../lib/earmarks';
import { subMoney, sumMoney } from '../../shared/money';
import { cn, formatDate, money } from '../lib/format';
import { doerHeld, useDoer } from '../lib/models';
import { Button, Card, Dialog, DialogForm, ErrorNote, failedToLoad, Field, IconButton, Input, LoadState, Money, NumberInput, Select, StaleNote, Switch, useToast } from './ui';

/** Which effects a payment in or out can have (as the server checks). */
const EFFECTS_IN: EarmarkEffect[] = ['source', 'from-pot', 'own-back', 'use', 'own'];
const EFFECTS_OUT: EarmarkEffect[] = ['use', 'to-pot', 'topped-up', 'source', 'own'];

export interface DecidePayment {
  pot: string;
  potName: string;
  transactionId: string;
  accountId: string;
  date: string;
  description: string;
  amount: number;
  /** The parts to start from: the decision there is, the suggestion, or how it counts now. */
  parts: { effect: EarmarkEffect; amount: number }[];
  reason?: string;
  /** There is a decision of yours already: it can be taken away. */
  decided?: boolean;
}

/** One decision for one payment (a fresh dialog for each payment), with its effect on the figure shown as you go. */
export function DecisionDialog({ payment, onClose }: { payment: DecidePayment | null; onClose: () => void }) {
  return payment ? <DecisionForm key={payment.transactionId} payment={payment} onClose={onClose} /> : null;
}

function DecisionForm({ payment, onClose }: { payment: DecidePayment; onClose: () => void }) {
  const form = useId();
  const { accountName } = useAppData();
  const toast = useToast();
  const [parts, setParts] = useState(payment.parts);
  const [reason, setReason] = useState(payment.reason ?? '');
  const [preview, setPreview] = useState<{ before: EarmarkFigures | null; after: EarmarkFigures | null } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Only the latest preview asked for is shown: an earlier one that answers late is dropped.
  const asked = useRef(0);
  const abs = Math.abs(payment.amount);
  const used = sumMoney(parts.map((p) => p.amount || 0));
  const rest = subMoney(abs, used);
  const body = { decisions: [{ pot: payment.pot, transaction: payment.transactionId, parts: parts.length ? parts.filter((p) => p.amount > 0) : null, reason: reason.trim() || undefined }] };
  const key = JSON.stringify(body);
  useEffect(() => {
    const n = ++asked.current;
    if (rest < 0 || parts.some((p) => !(p.amount > 0))) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      api<{ before: EarmarkFigures | null; after: EarmarkFigures | null }>('/earmarks/preview', { body })
        .then((r) => {
          if (n !== asked.current) return;
          setPreview(r);
          setPreviewError(null);
        })
        .catch((e: Error) => n === asked.current && setPreviewError(e.message));
    }, 300);
    return () => clearTimeout(timer);
    // `key` stands for the body.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const save = useApiMutation((b: Json) => api('/earmarks/decisions', { body: b }), {
    onSuccess: () => {
      toast({ tone: 'good', text: 'Decided' });
      onClose();
    },
  });
  const allowed = payment.amount > 0 ? EFFECTS_IN : EFFECTS_OUT;
  const invalid = rest < 0 || parts.some((p) => !(p.amount > 0)) || !parts.length;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`What did this do to ${payment.potName}?`}
      description="Your decision is kept with Set aside, by payment: nothing is written on the payment itself."
      footer={
        <>
          {payment.decided && (
            <Button variant="ghost" icon={<Trash2 className="size-4" />} loading={save.isPending} onClick={() => save.mutate({ decisions: [{ pot: payment.pot, transaction: payment.transactionId, parts: null }] })}>
              Take my decision away
            </Button>
          )}
          <Button variant="primary" saves disabled={invalid} loading={save.isPending} type="submit" form={form}>
            Decide
          </Button>
        </>
      }
    >
      <DialogForm id={form} onSave={() => save.mutate(body)} className="grid gap-4 text-sm">
        <div className="rounded-lg border border-line bg-panel-2 px-3 py-2">
          <div className="sensitive text-ink">{payment.description}</div>
          <div className="text-ink-3">
            {formatDate(payment.date)} · {accountName(payment.accountId)} · <span className="sensitive">{money(payment.amount)}</span>
          </div>
        </div>
        <div className="grid gap-2">
          {parts.map((p, i) => (
            <div key={i} className="flex items-end gap-2">
              <Field label={i === 0 ? 'Counted as' : ' '} className="min-w-0 flex-1">
                <Select aria-label={`Part ${i + 1}: counted as`} value={p.effect} onChange={(e) => setParts(parts.map((x, j) => (j === i ? { ...x, effect: e.target.value as EarmarkEffect } : x)))}>
                  {allowed.map((e) => (
                    <option key={e} value={e}>
                      {EFFECT_WORDS[e]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={i === 0 ? 'Amount' : ' '} className="w-32">
                <NumberInput aria-label={`Part ${i + 1}: amount`} value={p.amount} onValue={(v) => setParts(parts.map((x, j) => (j === i ? { ...x, amount: v ?? 0 } : x)))} />
              </Field>
              <IconButton label="Remove this part" onClick={() => setParts(parts.filter((_, j) => j !== i))}>
                <Trash2 className="size-4" />
              </IconButton>
            </div>
          ))}
          {parts.length < 5 && (
            <div>
              <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setParts([...parts, { effect: allowed[0]!, amount: Math.max(0, rest) }])}>
                Add a part
              </Button>
            </div>
          )}
          <p className={cn('sensitive', rest < 0 ? 'text-bad-ink' : 'text-ink-3')}>{rest < 0 ? `The parts add up to ${money(used)}, more than the payment.` : rest > 0 ? `The rest, ${money(rest)}, is your own money.` : 'All of it is counted.'}</p>
        </div>
        <Field label="Why" hint="For you later, and for agents proposing more like it.">
          <Input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Granny’s birthday money, saved" />
        </Field>
        {preview?.before && preview.after && (
          <div className="sensitive rounded-lg border border-line px-3 py-2 text-ink-2">
            Set aside {money(preview.before.setAside)} → <span className="text-ink">{money(preview.after.setAside)}</span> · spendable {money(preview.before.spendable)} → <span className="text-ink">{money(preview.after.spendable)}</span>
            {preview.before.toCheck !== preview.after.toCheck && (
              <>
                {' '}
                · to check {preview.before.toCheck} → {preview.after.toCheck}
              </>
            )}
          </div>
        )}
        {previewError && <p role="alert" className="text-bad-ink">{previewError}</p>}
        {save.error && <ErrorNote error={save.error} />}
      </DialogForm>
    </Dialog>
  );
}

/** The set-aside figures; never asked for when nothing is set up. */
export function useEarmarks() {
  const { data } = useAppData();
  return useApi<EarmarksResponse>(['earmarks'], '/earmarks', { enabled: data.earmarks.length > 0 });
}

/** Overview: what is spendable, and what each pot has set aside. Nothing when nothing is set up. */
export function EarmarksPanel() {
  const { data } = useAppData();
  const q = useEarmarks();
  if (!data.earmarks.length) return null;
  const r = q.data?.result;
  if (failedToLoad(q)) return <Card title="Set aside"><LoadState query={q} what="what is set aside" /></Card>;
  if (!r) {
    if (!q.data?.problems.length) return null;
    return (
      <Card title="Set aside" actions={<Link to="/earmarks" className="text-[13px] font-medium text-accent hover:underline">Details</Link>}>
        <p className="text-[13px] text-ink-2">{q.data.problems[0]}</p>
      </Card>
    );
  }
  const stale = r.accounts.filter((a) => a.role === 'everyday' && a.stale);
  return (
    <Card title="Set aside" actions={<Link to="/earmarks" className="text-[13px] font-medium text-accent hover:underline">Details</Link>}>
      <StaleNote query={q} className="mb-3" />
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <div className="text-xs text-ink-3">Spendable</div>
          <Money value={r.spendable} decimals={0} className="text-[22px] font-semibold tracking-tight text-ink" />
        </div>
        {r.pots.map((p) => (
          <div key={p.id}>
            <div className="text-xs text-ink-3">{p.setAside >= 0 ? `Set aside for ${p.name}` : `You've covered for ${p.name}`}</div>
            <Money value={Math.abs(p.setAside)} decimals={0} className="text-base font-semibold text-ink" />
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-ink-3">
        Worked out from your payments and balances{r.oldest ? `, to ${formatDate(r.oldest)}${r.newest && r.newest !== r.oldest ? `–${formatDate(r.newest)}` : ''}` : ''}.
        {stale.length > 0 && (
          <span className="ml-1 inline-flex items-center gap-1 text-warn-ink">
            <TriangleAlert className="size-3.5" aria-hidden /> {stale.map((a) => a.name).join(', ')} {stale.length === 1 ? 'is' : 'are'} out of date
          </span>
        )}
        {r.toCheck.length > 0 && (
          <Link to="/earmarks#to-check" className="ml-2 font-medium text-accent underline underline-offset-2">
            {r.toCheck.length} to check
          </Link>
        )}
      </p>
    </Card>
  );
}

/** The drawer's read-only "Set aside" section: what a payment counts as, worked out each time, never stored on it. */
export function EarmarkSection({ tx }: { tx: Transaction }) {
  const { data } = useAppData();
  const q = useEarmarks();
  const [deciding, setDeciding] = useState<DecidePayment | null>(null);
  const setup = q.data?.setup;
  if (data.earmarks.length && failedToLoad(q)) return <LoadState query={q} what="what is set aside" compact />;
  if (!data.earmarks.length || !setup || !q.data?.result || !setup.everyday.includes(tx.accountId)) return null;
  const said: string[] = [];
  // The pot it counts in, and its parts there: where a decision starts from.
  let countsIn: { pot: string; parts: { effect: EarmarkEffect; amount: number }[] } | undefined;
  for (const pot of q.data.result.pots) {
    if (tx.date < pot.start) continue;
    for (const line of pot.lines) {
      for (const row of line.rows) {
        if (row.transactionId !== tx.id) continue;
        countsIn ??= { pot: pot.id, parts: [] };
        if (countsIn.pot === pot.id && row.counted !== 0) countsIn.parts.push({ effect: line.effect, amount: Math.abs(row.counted) });
        const why = row.by === 'rule' ? `rule “${row.ruleName ?? row.ruleId}”` : row.by === 'decision' ? `your decision${row.reason ? `: “${row.reason}”` : ''}` : BY_WORDS[row.by];
        said.push(`${EFFECT_WORDS[line.effect]} (${pot.name}): ${money(Math.abs(row.counted))}, by ${why}.`);
      }
    }
  }
  const toCheck = q.data.result.toCheck.some((c) => c.transactionIds.includes(tx.id));
  const onItsWay = q.data.result.onItsWay.some((w) => w.transactionId === tx.id);
  if (!said.length && !toCheck && !onItsWay) said.push('Your own money: it doesn’t change what is set aside.');
  if (onItsWay) said.push('Money on its way between two everyday accounts: the other one’s statements don’t show it yet.');
  // The pot a decision would be for: the one it is decided for or counts in, else the first that has started by its day.
  const decidedPot = setup.decisions[tx.id]?.pot ?? countsIn?.pot;
  const pot = setup.pots.find((p) => p.id === decidedPot) ?? setup.pots.find((p) => p.start <= tx.date);
  return (
    <section>
      <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink">
        <HandCoins className="size-4 text-ink-3" /> Set aside
      </h3>
      <ul className="grid gap-1 text-[13px] text-ink-2">
        {said.map((s) => (
          <li key={s} className="sensitive">
            {s}
          </li>
        ))}
        {toCheck && (
          <li>
            <Link to="/earmarks#to-check" className="text-accent hover:underline">
              Waiting to be checked
            </Link>
          </li>
        )}
      </ul>
      {pot && (
        <button
          type="button"
          className="mt-1 text-[13px] text-accent hover:underline"
          onClick={() => {
            const decided = setup.decisions[tx.id];
            setDeciding({ pot: pot.id, potName: pot.name, transactionId: tx.id, accountId: tx.accountId, date: tx.date, description: tx.description, amount: tx.amount, parts: decided?.parts ?? (countsIn?.parts.length ? countsIn.parts : [{ effect: 'own', amount: Math.abs(tx.amount) }]), ...(decided ? { reason: decided.reason, decided: true } : {}) });
          }}
        >
          {setup.decisions[tx.id] ? 'Change your decision…' : 'Decide what it did…'}
        </button>
      )}
      <DecisionDialog payment={deciding} onClose={() => setDeciding(null)} />
    </section>
  );
}

/** Settings → Set aside: optional, and the only trace of it until it is set up. */
export function EarmarksSettings() {
  const { data } = useAppData();
  const publicDemo = usePublicDemo();
  const doer = useDoer('suggest-earmarks');
  const toast = useToast();
  const save = useApiMutation((on: boolean) => api('/settings', { method: 'PUT', body: { ...data.settings, agents: { ...data.settings.agents, earmarkSuggest: on } } as unknown as Json }), { onSuccess: () => toast({ tone: 'good', text: 'Saved' }) });
  return (
    <Card title={<span className="inline-flex items-baseline gap-2">Set aside <span className="text-xs font-normal text-ink-3">optional</span></span>}>
      <div className="grid gap-3 text-sm text-ink-2">
        <p>For money already in your everyday accounts that’s spoken for: tax to pay, money you hold for someone, a loan meant for rent. It works out how much of those accounts is yours to spend, with every payment behind the figure, from rules and your decisions; nothing is written on your payments. Goals are for saving towards something.</p>
        <p>{data.earmarks.length ? `Set up: ${data.earmarks.map((e) => e.name).join(', ')}.` : 'Not set up: nothing about it is worked out or shown.'}</p>
        <div>
          <Link to={data.earmarks.length ? '/earmarks' : '/earmarks#setup'} className="text-sm font-medium text-accent hover:underline">
            {data.earmarks.length ? 'Open Set aside' : 'Set one up'}
          </Link>
        </div>
        {data.earmarks.length > 0 && !publicDemo && (
          <Switch
            checked={data.settings.agents.earmarkSuggest}
            onChange={(v) => save.mutate(v)}
            label="Let a model suggest decisions"
            description={`On the Set aside page, “Suggest decisions” then asks ${doer ? `${doer.name} (${doer.model})` : 'the model set in Settings → Models'} about each payment to check, with the pot’s rules and your earlier decisions and their reasons, and what it is sure of becomes one proposal you review. It runs only when you press it and never changes a decision of yours. ${!doer || doer.local ? 'It stays on your own machines unless you allow an outside provider for it in Settings → Models.' : doer.held ? `You chose an outside provider for it, but it does nothing yet. ${doerHeld(doer)}` : `You allowed an outside provider for it in Settings → Models, so each payment asked about is sent to ${doer.destination}.`}`}
          />
        )}
      </div>
    </Card>
  );
}
