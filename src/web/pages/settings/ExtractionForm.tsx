import { useState } from 'react';
import { Link } from 'react-router';
import type { Settings as SettingsT } from '../../../shared/schema';
import { Callout, Card, Field, Input, Loading, LoadState, Switch, useToast } from '../../components/ui';
import { exchangeRatesOf } from '../../lib/amount-forms';
import { api, useApiMutation, useFirstTry } from '../../lib/api';
import { useAppData } from '../../lib/data';
import { SessionsLink } from '../../components/SessionsLink';
import { ModelsCard } from '../../components/ModelsCard';
import { useSystem } from '../../lib/system';
import { sameSettings, SaveBar } from './SaveBar';

export function ExtractionForm() {
  const { data } = useAppData();
  const toast = useToast();
  const sys = useSystem();
  const waiting = useFirstTry(sys);
  const [s, setS] = useState<SettingsT>(data.settings);
  const [fxText, setFxText] = useState<string | null>(null);
  const fxWrong = fxText !== null && exchangeRatesOf(fxText) === null;
  const save = useApiMutation(() => api('/settings', { method: 'PUT', body: s as unknown as Record<string, unknown> }), { onSuccess: () => { setFxText(null); toast({ tone: 'good', text: 'Settings saved' }); } });
  const ex = s.extraction;
  const setEx = (patch: Partial<SettingsT['extraction']>) => setS({ ...s, extraction: { ...ex, ...patch } });
  // The models there are head the form: arriving after it, they would push down what you are about to change.
  if (waiting) return <Loading />;
  return (
    <div className="flex flex-col gap-5">
      <LoadState query={sys} what="which models can be used" compact />
      <ModelsCard s={s} setS={setS} sys={sys.data} />
      <Card title="Reading PDFs and screenshots" description="CSV, OFX, QIF, Santander TXT, saved HMRC pages and recognised payslips are always read locally. Other files use the document reader and checker above.">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Files read at once">
            <Input type="number" min={1} max={4} value={ex.maxConcurrent} onChange={(e) => setEx({ maxConcurrent: Math.min(4, Math.max(1, Number(e.target.value) || 1)) })} />
          </Field>
        </div>
        <div className="mt-4">
          <Switch checked={ex.readReceipts} onChange={(v) => setEx({ readReceipts: v })} label="Read receipts" description={<span data-public="true">Suggest a split for each receipt. The local model takes a minute or two, Claude costs about $0.05 per receipt. You choose whether to save the split. When off, receipts are only stored.</span>} />
          <Switch checked={ex.rereadDocuments} onChange={(v) => setEx({ rereadDocuments: v })} label="Read stored documents again" description="Compare a fresh reading with a committed import and choose which changes to apply. Costs the same as a new reading." />
          <Switch checked={ex.readEverything} onChange={(v) => setEx({ readEverything: v })} label="Read everything a document prints" description="Keep full payslips, HMRC records and extra details such as rates, limits and NI tables. This takes longer and requires a successful evaluation. Saved HMRC pages and recognised payslips are always read in full locally." />
        </div>
      </Card>
      <Card title="Agents" description="Research sends only public identifiers such as fund names, ISINs and providers. Jobs using your data have no web access.">
        <div className="flex flex-col gap-3">
          <Switch checked={s.agents.enabled} onChange={(v) => setS({ ...s, agents: { ...s.agents, enabled: v } })} label="Let agents start jobs by themselves" description="Insights after imports and the month in review, within the budget below. You can always start any job yourself." />
          <Switch checked={s.agents.autoResearch} onChange={(v) => setS({ ...s, agents: { ...s.agents, autoResearch: v } })} label="Research by itself too" description="Research new funds and providers, refresh up to three stale records a day and review fallback assumptions weekly at most, within budget. When off, use Run now in Agent jobs." />
          <Switch checked={s.agents.insightsAfterImport} onChange={(v) => setS({ ...s, agents: { ...s.agents, insightsAfterImport: v } })} label="Insights after each import" />
          <Switch checked={s.agents.monthlyReview} onChange={(v) => setS({ ...s, agents: { ...s.agents, monthlyReview: v } })} label="A month in review once a month’s data is complete" />
          <Switch checked={s.agents.labelImports} onChange={(v) => setS({ ...s, agents: { ...s.agents, labelImports: v } })} label="Name imports with the agent" description="Runs independently a minute after you commit or file imports. Uses document type, provider, accounts and dates only, without amounts, numbers or tools. Local naming is free. Claude costs a few cents per batch within budget. History can name older imports and keeps your own names." />
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Refresh research after (days)">
              <Input type="number" min={7} max={730} value={s.agents.researchStaleAfterDays} onChange={(e) => setS({ ...s, agents: { ...s.agents, researchStaleAfterDays: Math.min(730, Math.max(7, Number(e.target.value) || 90)) } })} />
            </Field>
            <Field label="Background budget per day ($)" hint="Claude usage at API prices; the local model costs nothing">
              <Input type="number" min={0} max={100} step={1} value={s.agents.backgroundBudgetPerDayUsd} onChange={(e) => setS({ ...s, agents: { ...s.agents, backgroundBudgetPerDayUsd: Math.min(100, Math.max(0, Number(e.target.value) || 0)) } })} />
            </Field>
            <Field label="Background budget per month ($)">
              <Input type="number" min={0} max={1000} step={5} value={s.agents.backgroundBudgetPerMonthUsd} onChange={(e) => setS({ ...s, agents: { ...s.agents, backgroundBudgetPerMonthUsd: Math.min(1000, Math.max(0, Number(e.target.value) || 0)) } })} />
            </Field>
          </div>
          <div className="text-[13px] text-ink-3">
            Queue and research status in <Link to="/assumptions#jobs" className="text-accent underline underline-offset-2">Assumptions &amp; research → Agent jobs</Link>. Find transcripts in <SessionsLink />.
          </div>
        </div>
      </Card>
      <Card title="Account updates and exchange rates">
        <Field label="Flag accounts as stale after (days)">
          <Input type="number" min={7} max={365} value={s.staleAfterDays} onChange={(e) => setS({ ...s, staleAfterDays: Number(e.target.value) || 35 })} className="w-32" />
        </Field>
        <Field label="Exchange rates for foreign-currency accounts" hint={<span data-public="true">GBP per unit, e.g. USD=0.74, EUR=0.85</span>} error={fxWrong && <span data-public="true">Not all of it is a rate: write each as USD=0.74, with a comma between two.</span>} className="mt-3">
          <Input
            data-public="true"
            value={
              fxText ??
              Object.entries(s.fx)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')
            }
            onChange={(e) => {
              const raw = e.target.value;
              setFxText(raw);
              const fx = exchangeRatesOf(raw);
              if (fx) setS({ ...s, fx });
            }}
            onBlur={() => !fxWrong && setFxText(null)}
          />
        </Field>
      </Card>
      {save.error && <Callout tone="bad">{save.error.message}</Callout>}
      <SaveBar dirty={!sameSettings(s, data.settings) || fxWrong} blocked={fxWrong} saving={save.isPending} onSave={() => save.mutate(undefined)} onUndo={() => { setS(data.settings); setFxText(null); }} />
    </div>
  );
}
