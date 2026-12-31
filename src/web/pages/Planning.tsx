// The Planning Lab (docs/FORMULAS.md §23): four what-ifs over your own figures. Everything is worked out here
// in the browser (shared/planning.ts); the server only says where each starts. Nothing is saved: the
// address holds what you changed (but in privacy mode), and "Copy scenario link" the whole of the tab.

import { Link2, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { decodeScenario, encodeScenario, isPlanningTab, PLANNING_TABS, type PlanningDefaults, type PlanningInputs, type PlanningTab } from '../../shared/planning';
import { DebtTab } from '../components/planning/DebtTab';
import { DrawdownTab } from '../components/planning/DrawdownTab';
import { LisaTab } from '../components/planning/LisaTab';
import { TaxTab } from '../components/planning/TaxTab';
import { Button, Dialog, Input, LoadState, PageHeader, StaleNote, Tabs, useToast } from '../components/ui';
import { useApi } from '../lib/api';
import { usePrefs } from '../lib/prefs';

const TAB_LABELS: Record<PlanningTab, string> = { tax: 'Tax & taper', drawdown: 'Drawdown', lisa: 'Lifetime ISA', debt: 'Debt & runway' };

export default function Planning() {
  const q = useApi<PlanningDefaults>(['planning', 'defaults'], '/planning/defaults');
  return (
    <div>
      {q.data ? (
        <>
          <StaleNote query={q} className="mb-3" />
          <Lab key={q.data.on} defaults={q.data} />
        </>
      ) : (
        <>
          <PageHeader title="Planning" subtitle="Try a change and see what it does. Nothing here changes your data." />
          <LoadState query={q} what="the figures planning starts from" />
        </>
      )}
    </div>
  );
}

function Lab({ defaults }: { defaults: PlanningDefaults }) {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const [link, setLink] = useState<string | null>(null);
  const read = (from: URLSearchParams): { tab: PlanningTab; inputs: PlanningInputs } => {
    const asked = from.get('tab');
    const tab = isPlanningTab(asked) ? asked : 'tax';
    return { tab, inputs: { ...defaults.inputs, [tab]: decodeScenario(tab, from, defaults.inputs[tab]) } };
  };
  // `opened`: the drawdown the address gave, kept while you change it and look at other tabs.
  const [{ tab, inputs, opened }, setState] = useState(() => {
    const first = read(params);
    return { ...first, opened: first.inputs.drawdown };
  });

  // The address follows what you change, once you pause; a link opened here, or going back, is followed.
  const written = useRef(params.toString());
  const here = params.toString();
  useEffect(() => {
    if (here === written.current) return;
    written.current = here;
    const next = read(new URLSearchParams(here));
    setState((s) => ({ tab: next.tab, inputs: { ...s.inputs, [next.tab]: next.inputs[next.tab] }, opened: next.tab === 'drawdown' ? next.inputs.drawdown : s.opened }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `read` is the defaults', which a key resets
  }, [here]);
  const { privacy } = usePrefs();
  const differs = useMemo(() => encodeScenario(tab, inputs[tab], defaults.inputs[tab]).toString(), [tab, inputs, defaults]);
  const changed = differs !== `tab=${tab}`;
  // In privacy mode the address keeps only the tab: figures in it would be read off a shared screen.
  const address = privacy ? `tab=${tab}` : differs;
  useEffect(() => {
    if (address === written.current || (!written.current && address === 'tab=tax')) return;
    const t = setTimeout(() => {
      written.current = address;
      setParams(new URLSearchParams(address), { replace: true, preventScrollReset: true });
    }, 350);
    return () => clearTimeout(t);
  }, [address, setParams]);

  const change = <T extends PlanningTab>(which: T) => (next: PlanningInputs[T]) => setState((s) => ({ ...s, inputs: { ...s.inputs, [which]: next } }));
  const copy = async () => {
    const url = `${window.location.origin}/planning?${encodeScenario(tab, inputs[tab]).toString()}`;
    try {
      await navigator.clipboard.writeText(url);
      toast({ tone: 'good', text: 'Link copied. It holds the figures on this tab, so send it only to someone who may see them.' });
    } catch {
      // No clipboard without a secure connection: the link to copy by hand.
      setLink(url);
    }
  };
  // Stable, so a tab's workings are not redone when only the page around it changes.
  const ctx = useMemo(() => ({ on: defaults.on, dateOfBirth: defaults.dateOfBirth ?? undefined, statePensionFrom: defaults.statePensionFrom ?? undefined }), [defaults]);
  const mortgageRate = defaults.assumptions.debt.find((a) => a.key === 'mortgage.rate')?.value ?? 0;

  return (
    <>
      <PageHeader
        title="Planning"
        subtitle="Try a change and see what it does. Nothing here changes your data."
        actions={
          <>
            {changed && (
              <Button variant="ghost" icon={<RotateCcw className="size-4" />} onClick={() => setState((s) => ({ ...s, inputs: { ...s.inputs, [tab]: defaults.inputs[tab] } }))}>
                Back to your figures
              </Button>
            )}
            <Button icon={<Link2 className="size-4" />} onClick={() => void copy()}>
              Copy scenario link
            </Button>
          </>
        }
      />
      <Tabs value={tab} onChange={(t) => setState((s) => ({ ...s, tab: t }))} tabs={PLANNING_TABS.map((t) => ({ value: t, label: TAB_LABELS[t] }))} />
      {tab === 'tax' && <TaxTab inputs={inputs.tax} base={defaults.inputs.tax} seed={defaults.seeds.tax} onChange={change('tax')} />}
      {tab === 'drawdown' && <DrawdownTab inputs={inputs.drawdown} starts={[defaults.inputs.drawdown, opened]} ctx={ctx} seed={defaults.seeds.drawdown} assumptions={defaults.assumptions.drawdown} onChange={change('drawdown')} />}
      {tab === 'lisa' && <LisaTab inputs={inputs.lisa} ctx={ctx} seed={defaults.seeds.lisa} assumptions={defaults.assumptions.lisa} has={defaults.has.lisa} onChange={change('lisa')} />}
      {tab === 'debt' && <DebtTab inputs={inputs.debt} on={defaults.on} seed={defaults.seeds.debt} assumptions={defaults.assumptions.debt} mortgageRate={mortgageRate} onChange={change('debt')} />}
      <Dialog open={link !== null} onOpenChange={(o) => !o && setLink(null)} title="Copy this link" description="It holds the figures on this tab, so send it only to someone who may see them.">
        <Input readOnly className="sensitive" aria-label="Scenario link" value={link ?? ''} onFocus={(e) => e.target.select()} />
      </Dialog>
    </>
  );
}
