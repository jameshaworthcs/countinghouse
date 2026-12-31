// The optional Trading 212 live feed in the app: its state (GET /api/feeds), "the app is open" while
// a page is visible, the live value on its account's page, and its card in Settings.

import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { LiveFigure } from '../../shared/api';
import type { FeedOrdersSyncResponse, FeedsResponse, FeedStatus } from '../../shared/feeds';
import { formatDate, today } from '../../shared/dates';
import { sumMoney } from '../../shared/money';
import { api, useApi, useApiMutation } from '../lib/api';
import { plainRefusal } from '../lib/errors';
import { money, plural } from '../lib/format';
import { MarketDataCard } from './MarketData';
import { Badge, Button, Callout, Card, failedToLoad, Field, Input, KeyValue, LoadState, Money, StaleNote } from './ui';

const useFeeds = () => useApi<FeedsResponse>(['feeds'], '/feeds', { refetchInterval: 60_000 });

/** The Trading 212 feed's state; undefined until known. The live stream ('feed') refreshes it. */
export function useTrading212(): FeedStatus | undefined {
  const q = useFeeds();
  return q.data?.feeds.find((f) => f.id === 'trading-212');
}

const WATCH_EVERY_MS = 30_000;

/**
 * While a page of the app is visible, tell the server every 30 seconds, so the feed reads often (and
 * at once when its latest reading is stale). Nothing is sent when the feed is not set up.
 */
export function useFeedWatch(): void {
  const feed = useTrading212();
  const on = Boolean(feed?.configured);
  useEffect(() => {
    if (!on) return;
    const ping = () => {
      if (document.visibilityState === 'visible') void api('/feeds/trading-212/watch', { method: 'POST' }).catch(() => undefined);
    };
    ping();
    const timer = setInterval(ping, WATCH_EVERY_MS);
    document.addEventListener('visibilitychange', ping);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', ping);
    };
  }, [on]);
}

/** "8s ago", "3 min ago", "2 h ago", or the date: ticking each second. */
function useAgo(iso: string | undefined): string {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return '—';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return formatDate(iso.slice(0, 10));
}

/** HH:MM:SS: readings come seconds apart. */
const timeOf = (iso: string) => iso.slice(11, 19);

function RefreshButton({ size = 'sm' }: { size?: 'sm' | 'md' }) {
  const refresh = useApiMutation(() => api('/feeds/trading-212/refresh', { method: 'POST' }));
  return (
    <Button size={size} icon={<RefreshCw className="size-3.5" />} loading={refresh.isPending} onClick={() => refresh.mutate(undefined)}>
      Refresh
    </Button>
  );
}

/** "read 20:40:04 (8s ago)": when a live reading was taken, ticking. */
export function LiveAt({ at }: { at: string }) {
  const ago = useAgo(at);
  return (
    <span>
      read {timeOf(at)} ({ago})
    </span>
  );
}

/** Under an account's value when it is a live reading: when it was read, and the recorded value it stands in for. */
export function LiveSub({ live, currency }: { live: LiveFigure; currency: string }) {
  return (
    <span>
      live from {live.feed}, <LiveAt at={live.at} />
      {live.recorded !== null && (
        <>
          {' '}
          · recorded <Money value={live.recorded} currency={currency} />
          {live.recordedAsOf ? ` (${formatDate(live.recordedAsOf)})` : ''}
        </>
      )}
    </span>
  );
}

/** On the linked account's page: the latest reading's detail, and whether it counts. Shown only when the feed is on and linked to it. */
export function LiveAccountValue({ accountId, live }: { accountId: string; live: boolean }) {
  const feed = useTrading212();
  const latest = feed?.latest;
  const ago = useAgo(latest?.at);
  if (!feed?.configured || feed.accountId !== accountId || !latest) return null;
  const cash = sumMoney([latest.cash.free, latest.cash.inPies, latest.cash.reserved]);
  return (
    <Callout
      tone={feed.lastError || feed.heldBack ? 'warn' : 'neutral'}
      className="mb-5"
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          Trading 212 live
          <span className="font-normal text-ink-3">
            read {timeOf(latest.at)} ({ago})
          </span>
          {feed.environment === 'demo' && <Badge tone="warn">practice account</Badge>}
        </span>
      }
      action={<RefreshButton />}
    >
      Invested <span className="sensitive">{money(latest.investments.value)}</span> · cash <span className="sensitive">{money(cash)}</span> · unrealised gain <span className="sensitive">{money(latest.investments.unrealisedGain, { sign: true })}</span>
      {latest.contributions !== undefined && (
        <>
          {' '}
          · paid in <span className="sensitive">{money(latest.contributions)}</span>
        </>
      )}
      .{' '}
      {live ? 'The value above is this reading; about one an hour is recorded as a valuation.' : 'The value above is the recorded one: this reading is over an hour old, or older than the latest recorded.'}
      {feed.heldBack && <> A reading at {timeOf(feed.heldBack.at)} was held back: {feed.heldBack.reason}.</>}
      {feed.lastError && <> Last try failed: {feed.lastError}</>}
    </Callout>
  );
}

/** What a sync of the filled orders found: how many are in the draft, what was left out and why, and where to review it. */
export function OrdersSynced({ r }: { r: FeedOrdersSyncResponse }) {
  const left = (
    [
      [r.left.recorded, 'recorded already'],
      [r.left.waiting, 'waiting in another import'],
      [r.left.leftOutByYou, 'left out by you before'],
      [r.left.notFilled, 'never filled'],
      [r.left.notTrades, 'not trades'],
    ] as [number, string][]
  ).filter(([n]) => n > 0);
  return (
    <Callout tone={r.importId ? 'good' : 'neutral'} title={r.created ? `${plural(r.created, 'filled order')} to review` : r.importId ? 'Part filled orders to review' : 'No new orders'}>
      <div className="flex flex-col gap-1.5">
        {r.skipped > 0 && (
          <p>
            {plural(r.skipped, 'order')} left out{left.length ? `: ${left.map(([n, why]) => `${n} ${why}`).join(', ')}` : ''}.
          </p>
        )}
        {r.partFilled.length > 0 && (
          <div>
            Called off after part was filled, so in the draft unticked for you to decide:
            <ul className="mt-0.5 list-disc pl-4">
              {r.partFilled.map((p) => (
                <li key={p.orderId}>
                  {formatDate(p.date)}: {p.side === 'buy' ? 'bought' : 'sold'} <span className="sensitive tabular-nums">{p.units.toLocaleString('en-GB', { maximumFractionDigits: 6 })}</span> {p.ticker}
                </li>
              ))}
            </ul>
          </div>
        )}
        {r.more && <p>There is more history to read: sync again and it goes on from here.</p>}
        {r.importId && (
          <p>
            Nothing is recorded until you commit it.{' '}
            <Link to={`/import/${r.importId}`} className="font-medium text-accent underline underline-offset-2">
              Review draft
            </Link>
          </p>
        )}
      </div>
    </Callout>
  );
}

/** The account's filled orders, read when asked into one import that waits for your review. */
function OrderHistory({ feed }: { feed: FeedStatus }) {
  const [since, setSince] = useState('');
  const sync = useApiMutation(() => api<FeedOrdersSyncResponse>(`/feeds/${feed.id}/orders/sync`, { method: 'POST', body: since ? { since } : {} }));
  const o = feed.orders!;
  return (
    <section className="mt-5 flex flex-col gap-3 border-t border-line pt-4" aria-label="Filled order history">
      <div>
        <h3 className="text-sm font-medium text-ink">Filled order history</h3>
        <p className="mt-0.5 max-w-[65ch] text-[13px] text-ink-3">
          Buys and sells not recorded yet, as one draft to review. {o.readAt ? `${plural(o.count, 'order')} read, last on ${formatDate(o.readAt.slice(0, 10))}${o.complete ? '' : ', with more still to read'}.` : 'Not read yet.'}
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Since (optional)" className="w-44">
          <Input type="date" value={since} max={today()} onChange={(e) => setSince(e.target.value)} />
        </Field>
        <Button loading={sync.isPending} onClick={() => sync.mutate(undefined)}>
          Sync order history
        </Button>
      </div>
      {sync.error && <Callout tone="bad">{plainRefusal(sync.error.message, { since: 'Since' })}</Callout>}
      {sync.data && !sync.isPending && <OrdersSynced r={sync.data} />}
    </section>
  );
}

/** Settings → Feeds & market data: whether the optional feed is set up, and how it is doing. */
export function LiveFeedsSettings() {
  const feeds = useFeeds();
  const feed = useTrading212();
  const ago = useAgo(feed?.latest?.at);
  if (failedToLoad(feeds)) return <Card title="Feeds"><LoadState query={feeds} what="your feeds" /></Card>;
  if (!feed) return null;
  const minutes = (m: number) => (m % 60 === 0 ? `${m / 60} h` : `${m} min`);
  const cash = feed.cashMovements;
  return (
    <div className="flex flex-col gap-5">
      <StaleNote query={feeds} />
      <Card
        title={
          <span className="inline-flex items-baseline gap-2">
            Trading 212 <span className="text-xs font-normal text-ink-3">optional</span>
          </span>
        }
        description="Reads an Invest or Stocks ISA account’s value, holdings and money paid in from Trading 212’s own API: every few seconds while the app is open, less often otherwise. Today’s figures count the latest reading; about one an hour, and the close, are recorded as valuations and committed. Only your API key goes to Trading 212; nothing of yours is sent."
        actions={feed.configured ? <RefreshButton size="md" /> : undefined}
      >
        {!feed.configured ? (
          <Callout tone="neutral" title="Not set up">
            The app works the same without it. To turn it on, make an API key in Trading 212 (Settings → API, with only the permissions to read account data, the portfolio and the history, and limited to this server’s IP address), then set <code>FINANCE_T212_API_KEY</code> and <code>FINANCE_T212_API_SECRET</code> in the server’s <code>.env</code> and restart it. See docs/SELF_HOSTING.md, “Trading 212 live feed”.
          </Callout>
        ) : (
          <>
            {feed.lastError && (
              <Callout tone="bad" className="mb-3" title="The last reading failed">
                {feed.lastError}
              </Callout>
            )}
            {feed.linkProblem && (
              <Callout tone="warn" className="mb-3" title="Not linked to an account">
                {feed.linkProblem}
              </Callout>
            )}
            {feed.heldBack && (
              <Callout tone="warn" className="mb-3" title={`The reading at ${timeOf(feed.heldBack.at)} was held back`}>
                {feed.heldBack.reason}. It is not shown or recorded; the next reading that agrees with it confirms it.
              </Callout>
            )}
            {feed.recordError && (
              <Callout tone="bad" className="mb-3" title="Recording a reading failed">
                {feed.recordError}
              </Callout>
            )}
            <KeyValue
              items={[
                ['Service', feed.environment === 'demo' ? 'Practice money (demo.trading212.com)' : 'Real money (live.trading212.com)'],
                ['Account', feed.accountName ? `${feed.accountName}${feed.latest?.accountLast4 ? ` (•••• ${feed.latest.accountLast4})` : ''}` : '—'],
                ['Latest reading', feed.latest ? <span><Money value={feed.latest.totalValue} currency={feed.latest.currency} /> at {timeOf(feed.latest.at)} on {formatDate(feed.latest.at.slice(0, 10))} ({ago})</span> : 'none yet'],
                ['Paid in', feed.latest?.contributions !== undefined ? <span><Money value={feed.latest.contributions} /> net, from {cash?.count ?? 0} cash movements read {cash ? `at ${timeOf(cash.readAt)}` : ''}</span> : feed.cashError ? `Not known: ${feed.cashError}` : 'Not known yet'],
                ['Last recorded', feed.lastRecorded ? `${timeOf(feed.lastRecorded.at)} on ${formatDate(feed.lastRecorded.at.slice(0, 10))}${feed.lastRecorded.why ? ` (${feed.lastRecorded.why})` : ''}` : 'none yet'],
                ['Now', !feed.running ? 'Not reading by itself (this instance does not serve the app)' : feed.watched ? `The app is open: reading every ${feed.intervals.watchedSeconds}s` : `Reading every ${minutes(feed.intervals.backgroundMinutes)} in market hours, every ${minutes(feed.intervals.quietMinutes)} otherwise`],
                ['Next reading', feed.nextAt ? `${timeOf(feed.nextAt)}${feed.failures ? ` (after ${feed.failures} failure${feed.failures === 1 ? '' : 's'} in a row)` : ''}` : '—'],
              ]}
            />
            {feed.orders && <OrderHistory feed={feed} />}
          </>
        )}
      </Card>
      <MarketDataCard />
    </div>
  );
}
