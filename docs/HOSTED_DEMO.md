# The hosted demo

A public copy of the demo at `countinghouse.j-h.ai`: invented data, no sign-in, and nothing a visitor can change.
The owner approved this design on 2026-12-31 ([DECISIONS.md](DECISIONS.md)). **The mode is built; nothing is hosted.**
The container image comes next, and hosting it needs a separate approval.

## What the owner decided

| Question | Decision |
|---|---|
| Address | `countinghouse.j-h.ai` |
| Who can open it | Anyone, with no sign-in. Search engines may index it. It is linked from j-h.ai |
| Reset | Every hour |
| Rate limit | 20 requests a second for each address, with bursts of 100, adjusted after measuring a page load |
| Rules | An exception to the sign-in and private-network rules, for generated demo data only |

## The mode: `FINANCE_PUBLIC_DEMO=1`

One middleware (`src/server/publicdemo.ts`), after the Host check and before the audit log, so a refused request
writes nothing:

- **GET and HEAD** pass without a session. `authGate` is skipped in this mode only.
- **Every other method** gets 403 with the code `demo_read_only`. That includes the routes that only preview or check
  something: a rule with no exceptions is easier to trust.
- **Hidden (404):** `/api/audit`, `/api/sessions`, `/api/tokens`, `/api/git` and `/api/auth/oidc`.
- **`/api/events`** answers 204, so no stream is held open. The demo's pages never ask for it, as nothing changes there.
- **`/api/system`** answers with a shorter list of allowed fields than the one all demo data has
  (`src/server/system-view.ts`): no folder, tool, model provider or git state, even by a stand-in name. `/api/bootstrap`
  leaves the server's folders empty. An unexpected error says only that something went wrong.
- **API answers** may be cached for a minute (`public, max-age=60`): every visitor gets the same ones. Refusals, errors
  and `/api/health` are never cached.
- **Pages** drop the `noindex` that every other copy of the app sends, and `/robots.txt` allows everything, so search
  engines may list them.
- **Report dates** outside the data are brought to its nearest end (`reportRange`). Three centuries of days took over half
  a second each time, which a burst of different ranges could use to hold the server up.
- **Nothing runs by itself**: no inbox, no feed, no watching the data for changes.

It refuses to start, as `FINANCE_DEMO_CODESPACE` does ([SELF_HOSTING.md](SELF_HOSTING.md), "The demo in a codespace"),
unless the data exists, is not tracked in git and is in a folder named for the demo. It also refuses with a login, an
OIDC client, a model provider or a feed key set, and names the setting without its value. `main.ts` refuses a
non-loopback address without a login, except in this mode.

The interface says "Invented data. Read-only." on every page and leaves out what can't work (`inPublicDemo` in
`src/web/lib/nav.ts`):

- Ask, imports, proposals, agent jobs and sessions, and the settings about the server. Their addresses say "Not part of
  this demo". A document already recorded keeps its page, as the source of its figures.
- The set-aside setup and the salary or dividend calculator, which are worked out by a POST.

Other forms stay, to show how the app is used. Saving one says that the demo is read-only and nothing was changed.

To see it: `npm run demo:reset && npm run build`, then `FINANCE_PUBLIC_DEMO=1 FINANCE_DATA_DIR=demo-data PORT=4770 npm run serve`.

## Tests

`tests/publicdemo.test.ts` and `tests/publicdemo-ui.test.ts`:

- The routes are listed from the running app and every one that isn't GET or HEAD is refused, so a new route is covered
  without anyone remembering to add it.
- No file in the data or the work area changes, after every route has been asked, and `/api/system` holds no path.
- Each reason to refuse to start.

`npm run screens` shoots the pages this mode has, one it leaves out, and what a refused change says.

A prototype of the middleware was run at `7cbee6c`: all 144 routes that change something were refused and no file
changed. Memory reached 347 MB with 20 requests at a time and a 256 MB heap.

## Data and reset

`scripts/demo-data.ts` makes the household from a fixed seed, dated back from today. The server's start-up makes it in
memory (tmpfs), then serves it, and a timer restarts the server every hour. Nothing can change in between, so the reset
only keeps the dates current. No folder of the host is mounted, so real data can't be served by mistake.

## Container

Node 24, a user of its own, read-only files, no privileges, no outbound network, no `.env` and no keys. 512 MB of
memory, half a CPU and 64 processes. CI builds and signs the image, and the host pulls it by digest.

## Order

1. The mode, its tests and the interface, with the README and `CLAUDE.md`'s security invariants. **Done.**
2. The container image and its signed build.
3. Hosting, after the owner approves it.
4. The link from j-h.ai, once the demo has been up for a week.
