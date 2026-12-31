// What changed your pools in a year with no trade: splits, takeovers, demergers, capital paid back and transfers
// between spouses. Each says what was done, by which rule, and what every pool it touched held before and after.

import type { CgtActionView } from '../../../shared/api';
import { Card, Money } from '../ui';
import { KINDS } from './kinds';
import { Breakdown, Line, orUnknown, Problems } from './Trace';
import { Day, Units } from './text';

const HEADS = ['Units before', 'Units after', 'Cost before', 'Cost after'];

/** What was done with money that came with no share sold, and the rule that says so. */
function CashWords({ a }: { a: CgtActionView }) {
  if (!a.cash) return null;
  const { amount, treatment, cost, gain } = a.cash;
  const money = <Money value={amount} />;
  if (a.kind === 'equalisation') return <>{money} is part of what the units were bought for, so it is not income, and {cost === null ? 'comes' : <><Money value={cost} /> comes</>} off their cost (CG57705).</>;
  switch (treatment) {
    case 'off-cost':
      return <>{money} in money is small beside the shares, so it comes off their cost and nothing is taxed now (TCGA 1992 s122(2)).</>;
    case 'past-cost':
      return <>{money} in money is small, and more than the shares cost. It takes all <Money value={cost} /> of that, and the other {orUnknown(gain)} is a gain, as you can elect (TCGA 1992 s122(4)).</>;
    case 'part-disposal':
      return <>{money} in money is a disposal of part of the shares. {cost === null ? 'What goes with it of their cost is not known.' : <><Money value={cost} /> of their cost goes with it, by what each part was worth: a {gain !== null && gain < 0 ? 'loss' : 'gain'} of {orUnknown(gain === null ? null : Math.abs(gain))} (TCGA 1992 s42).</>}</>;
    case 'not-known':
      return <>{money} in money is a disposal of part of the shares, and what goes with it of their cost is not known.</>;
  }
}

function Words({ a }: { a: CgtActionView }) {
  const other = a.pools.find((p) => p.key !== a.key)?.name ?? 'the new shares';
  const carried = a.costCarried === null ? 'a cost not known' : <Money value={a.costCarried} />;
  switch (a.kind) {
    case 'stock_split':
      return <><Units value={a.ratio!.to} /> new for every <Units value={a.ratio!.from} /> old. The new shares stand for the old: the same cost, and no sale (TCGA 1992 s127).</>;
    case 'share_exchange':
      return <>All of it was given for <Units value={a.units!} unit /> of {other}, which have {carried} of its cost. It is no sale of the old shares (TCGA 1992 ss127 and 135). <CashWords a={a} /></>;
    case 'demerger':
      return <><Units value={a.units!} unit /> of {other} came beside it, with {carried} of its cost, by what each was worth that day (TCGA 1992 ss130 and 192).</>;
    case 'return_of_capital':
    case 'equalisation':
      return a.cash ? <CashWords a={a} /> : <>It counts for nothing yet.</>;
    case 'spouse_transfer_in':
      return <><Units value={a.units!} unit /> came at what they cost your partner, {carried} (TCGA 1992 s58).</>;
    case 'spouse_transfer_out':
      return <><Units value={a.units!} unit /> went at what they cost you, {carried}, with no gain and no loss. That is what they cost your partner (TCGA 1992 s58).</>;
  }
}

export function CorporateActions({ list, year }: { list: CgtActionView[]; year: string }) {
  return (
    <Card title={`Corporate actions and transfers in ${year}`} description="What changed your pools with no trade, and what each held before and after. None is a sale, though money that came with one can be." padded={false}>
      <ul className="divide-y divide-line border-t border-line">
        {list.map((a) => (
          <li key={a.id} className="flex flex-col gap-2 px-5 py-4 text-[13px]">
            <div>
              <div className="text-sm font-medium [overflow-wrap:anywhere] text-ink">
                {a.name}
                <span className="font-normal text-ink-3"> · {KINDS[a.kind].label}, <Day date={a.date} />{a.from === 'statement' && ', from your statements'}</span>
              </div>
              <p className="mt-0.5 max-w-[75ch] [overflow-wrap:anywhere] text-ink-2">
                <Words a={a} />
              </p>
            </div>
            <Problems list={a.problems} />
            {a.pools.length > 0 && (
              <Breakdown first="Pool" heads={HEADS}>
                {a.pools.map((p) => (
                  <Line key={p.key} heads={HEADS} figures={[<Units value={p.unitsBefore} />, <Units value={p.unitsAfter} />, orUnknown(p.costBefore), orUnknown(p.costAfter)]}>
                    <span className="[overflow-wrap:anywhere] text-ink">{p.name}</span>
                  </Line>
                ))}
              </Breakdown>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
