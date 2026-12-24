// Settings → Feeds & market data: the public market data (src/server/feeds/market-data.ts), daily exchange rates and
// fund and ETF prices. Off unless turned on, each by itself; only public codes are ever asked for, and
// only when you press the button. What would be sent is listed here, code by code.

import { RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { formatDate } from '../../shared/dates';
import type { MarketDataRefreshResponse, MarketDataStatus } from '../../shared/feeds';
import type { Settings } from '../../shared/schema';
import { api, useApi, useApiMutation, type Json } from '../lib/api';
import { useAppData } from '../lib/data';
import { plural } from '../lib/format';
import { Button, Callout, Card, ErrorNote, Loading, Switch, TableScroll, tableClasses, useToast } from './ui';

type Part = 'fx' | 'prices';

/**
 * The settings with one part turned on or off. The other is written as it stands now, so a part left on
 * under a switch that was off is never turned on with this one.
 */
export function withMarketData(was: Settings['marketData'], now: Record<Part, boolean>, part: Part, on: boolean): NonNullable<Settings['marketData']> {
  const next = { ...now, [part]: on };
  return { enabled: next.fx || next.prices, fx: { ...was?.fx, enabled: next.fx }, prices: { ...was?.prices, enabled: next.prices } };
}

/** How many series have anything recorded, and the oldest of their latest days: how far they are all known to. */
function coverage(series: { latest: string | null }[], one: string, many: string): string {
  if (!series.length) return `No ${many} to ask for.`;
  const known = series.flatMap((s) => (s.latest ? [s.latest] : [])).sort();
  if (!known.length) return `Nothing recorded yet for ${plural(series.length, one, many)}.`;
  return `${known.length} of ${series.length} recorded, each to ${formatDate(known[0]!)} or later.`;
}

/** What a refresh did, in words. */
export function refreshWords(r: MarketDataRefreshResponse): string {
  const points = r.written.reduce((s, w) => s + w.points, 0);
  const codes = new Set(r.written.map((w) => w.code)).size;
  if (!r.asked.length) return 'Everything is up to date: nothing was asked for.';
  return points ? `${plural(points, 'new day')} recorded for ${plural(codes, 'code')}.` : 'Nothing new was published.';
}

function Result({ r }: { r: MarketDataRefreshResponse }) {
  const problems = [...r.failed.map((f) => ({ ...f, date: undefined })), ...r.rejected];
  return (
    <Callout tone={problems.length ? 'warn' : 'good'} title={refreshWords(r)}>
      {problems.length > 0 && (
        <ul className="list-disc pl-4">
          {problems.slice(0, 8).map((p, i) => (
            <li key={i}>
              <span className="font-mono text-xs">{p.code}</span>
              {p.date ? ` on ${formatDate(p.date)}` : ''}: {p.reason}
            </li>
          ))}
          {problems.length > 8 && <li>and {problems.length - 8} more</li>}
        </ul>
      )}
    </Callout>
  );
}

export function MarketDataCard() {
  const { data } = useAppData();
  const toast = useToast();
  const q = useApi<MarketDataStatus>(['feeds', 'market-data'], '/feeds/market-data');
  const [result, setResult] = useState<MarketDataRefreshResponse | null>(null);
  const save = useApiMutation((marketData: NonNullable<Settings['marketData']>) => api('/settings', { method: 'PUT', body: { ...data.settings, marketData } as unknown as Json }), {
    onSuccess: () => toast({ tone: 'good', text: 'Saved' }),
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  const refresh = useApiMutation(() => api<MarketDataRefreshResponse>('/feeds/market-data/refresh', { method: 'POST' }), {
    onSuccess: (r) => {
      setResult(r);
      toast({ tone: r.failed.length ? 'bad' : 'good', text: refreshWords(r) });
    },
    onError: (e) => toast({ tone: 'bad', text: e.message }),
  });
  if (q.error) return <ErrorNote error={q.error} />;
  const s = q.data;
  if (!s) return <Loading />;
  const now = { fx: s.fx.enabled, prices: s.prices.enabled };
  const any = now.fx || now.prices;
  const rows = [
    ...s.fx.series.map((x) => ({ key: `fx:${x.currency}`, code: x.currency, name: `Pounds for one ${x.currency}`, provider: s.fx.provider, latest: x.latest, on: now.fx })),
    ...s.prices.series.map((x) => ({ key: x.instrumentId, code: x.code, name: x.name, provider: s.prices.provider, latest: x.latest, on: now.prices })),
  ];
  return (
    <Card
      title={
        <span className="inline-flex items-baseline gap-2">
          Public market data <span className="text-xs font-normal text-ink-3">optional</span>
        </span>
      }
      description="Daily exchange rates and closing prices, so a foreign balance or a fund can be valued between statements. Off until you turn it on, and asked for only when you press Refresh."
      actions={
        <Button icon={<RefreshCw className="size-3.5" aria-hidden />} disabled={!any} loading={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
          Refresh market data
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <Callout tone="neutral">Only public codes leave this machine: a currency’s three letters, or a fund’s ISIN or ticker, with the days asked for. Never a balance, units held, an account or your name.</Callout>
        <div className="flex flex-col gap-2">
          <Switch checked={now.fx} onChange={(on) => save.mutate(withMarketData(data.settings.marketData, now, 'fx', on))} label="Daily exchange rates" description={`From ${s.fx.provider}, by currency code. ${coverage(s.fx.series, 'currency', 'currencies')}`} />
          <Switch checked={now.prices} onChange={(on) => save.mutate(withMarketData(data.settings.marketData, now, 'prices', on))} label="Daily fund and ETF prices" description={`From ${s.prices.provider}, by ISIN or ticker. ${coverage(s.prices.series, 'fund', 'funds')}`} />
        </div>
        {result && <Result r={result} />}
        {s.lastRun && !result && (
          <p className="text-[13px] text-ink-3">
            Last refreshed {formatDate(s.lastRun.at.slice(0, 10))} at {s.lastRun.at.slice(11, 16)}: {plural(s.lastRun.written, 'record')} written{s.lastRun.problems ? `, ${plural(s.lastRun.problems, 'problem')}` : ''}.
          </p>
        )}
        {rows.length > 0 && (
          <details>
            <summary className="cursor-pointer text-[13px] font-medium text-ink-2">Every code that would be sent ({rows.length})</summary>
            <TableScroll label="Codes asked for" className="mt-2">
              <table className={tableClasses.table} aria-label="Codes asked for">
                <thead>
                  <tr>
                    <th className={tableClasses.th}>Code</th>
                    <th className={tableClasses.th}>What it is</th>
                    <th className={tableClasses.th}>Asked of</th>
                    <th className={tableClasses.th}>Recorded to</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key}>
                      <td className={`${tableClasses.td} font-mono text-xs whitespace-nowrap`}>{r.code}</td>
                      <td className={tableClasses.td}>{r.name}</td>
                      <td className={`${tableClasses.td} whitespace-nowrap text-ink-2`}>
                        {r.provider}
                        {!r.on && <span className="text-ink-3"> (off)</span>}
                      </td>
                      <td className={`${tableClasses.td} whitespace-nowrap tabular-nums`}>{r.latest ? formatDate(r.latest) : <span className="text-ink-3">nothing yet</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          </details>
        )}
        {s.prices.withoutCode.length > 0 && <p className="max-w-[75ch] text-[13px] text-ink-3">Never asked for, with no ISIN or ticker recorded: {s.prices.withoutCode.map((x) => x.name).join(', ')}.</p>}
      </div>
    </Card>
  );
}
