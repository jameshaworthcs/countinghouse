# The hosted demo: plan

A public copy of the demo at `countinghouse.j-h.ai`: invented data, no sign-in, and nothing a visitor can change.
**Not built.** The owner approved this design on 2026-12-31 ([DECISIONS.md](DECISIONS.md)). Hosting it needs a
separate approval, once the mode below is merged.

## What the owner decided

| Question | Decision |
|---|---|
| Address | `countinghouse.j-h.ai` |
| Who can open it | Anyone, with no sign-in. Search engines may index it. It is linked from j-h.ai |
| Reset | Every hour |
| Rate limit | 20 requests a second for each address, with bursts of 100, adjusted after measuring a page load |
| Rules | An exception to the sign-in and private-network rules, for generated demo data only |

## The mode: `FINANCE_PUBLIC_DEMO=1`

One middleware, after the Host check and before the audit log, so a refused request writes nothing:

- **GET and HEAD** pass without a session. `authGate` is skipped in this mode only.
- **Every other method** gets 403 with the code `demo_read_only`. That includes the routes that only preview or check
  something: a rule with no exceptions is easier to trust.
- **Hidden (404):** `/api/audit`, `/api/sessions`, `/api/tokens`, `/api/git` and `/api/auth/oidc`.
- **`/api/events`** answers 204, so no stream is held open. One tab of a browser asks again, less and less often: down to
  every half a minute with a tab in view, and every five minutes with none (`src/web/lib/live.ts`).
- **`/api/system`** answers with a list of allowed fields, and on demo data names no folder or host (built:
  `src/server/system-view.ts`).
- **API answers** may be cached for a minute (`public, max-age=60`): every visitor gets the same ones.

It refuses to start, as `FINANCE_DEMO_CODESPACE` does ([SELF_HOSTING.md](SELF_HOSTING.md), "The demo in a codespace"),
unless the data exists, is not tracked in git and is in a folder named for the demo. It also refuses with a login, an
OIDC client, a model provider or a feed key set. `main.ts` refuses a non-loopback address without a login, and needs
the same exception.

The interface says "Invented data. Read-only." on every page and hides what can't work: Ask, imports and agent jobs.

## Tests

- List the routes from the running app and check that every one that isn't GET or HEAD is refused, so a new route is
  covered without anyone remembering to add it.
- Check that no file in the data or the work area changes, and that `/api/system` holds no path.
- Check each reason to refuse to start.
- Look at every page (`npm run screens`) in this mode.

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

1. The mode, its tests and the interface. The README ("there is no hosted version", "never the public internet") and
   `CLAUDE.md`'s security invariants change in the same pull request.
2. The container image and its signed build.
3. Hosting, after the owner approves it.
4. The link from j-h.ai, once the demo has been up for a week.
