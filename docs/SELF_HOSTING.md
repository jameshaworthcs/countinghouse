# Running it as a service

How to run the app on a machine of your own as a long-lived service: a systemd unit, Caddy in
front of it on a private network, deploys from a worktree that roll back on failure, sign-in, agent
access and backups. Everything here is optional: `npm run dev` and `npm run demo` need none of it.

## The layout

Code and data live in two repositories, so the code can be shared and the data never is.

```
browser (on your private network, a tailnet say)
  │   finance.example.com → this machine's private addresses only
  ▼
Caddy (binds only those addresses, :443/:80)
  │   reverse_proxy, keeps Host, never buffers the event stream
  ▼
finance.service  →  node (tsx) src/server/main.ts   127.0.0.1:4750   (loopback only)
   code: ~/dev/finance-live          a worktree of the code checkout, at the commit last deployed
   data: ~/dev/finance-data/data     the data repository: git-versioned, auto-committed on main
         ~/dev/finance-data/.work/live  uploads waiting for review, job state, the audit log,
                                     agent session transcripts (not in git)
         ~/dev/finance-data/inbox    drop folder
   claude CLI (your login) for PDFs, screenshots and agent jobs
```

- **The code checkout** (`~/dev/finance` in these examples) is where you develop. It holds no real
  data: `npm run dev` and `npm run demo` use generated demo data, gitignored.
- **The data repository** (`~/dev/finance-data`) holds `data/`, the work area and the inbox. Make
  it with `npm run init-data -- ~/dev/finance-data`: it is a git repository of its own, with no
  remote and a `pre-push` hook that refuses every push, and its `.gitignore` keeps the work area
  and the inbox out of git. The command prints the `.env` lines that point the app at it.
- **The live worktree** (`~/dev/finance-live`) is a `git worktree` of the code checkout at the
  commit last deployed. You never edit it.

Paths are examples: `FINANCE_DATA_REPO` and `FINANCE_LIVE_DIR` choose others.

## Development and live

The live site and development are separate, so nothing you build, test or half-edit reaches it
until you deploy.

| | Code checkout | Live worktree |
|---|---|---|
| Code | whatever is on disk | the commit last deployed, detached, never edited |
| Data | demo data (gitignored) | `FINANCE_DATA_DIR`, in the data repository |
| `.env` | no production settings | the login, `PORT=4750`, the allowed host and the data paths (0600) |
| Ports | `npm run dev` API 4760 + UI 4761, `npm run demo` 4770 | 4750, behind Caddy |

- **Deploy** with `npm run deploy` (or `npm run deploy -- <commit>`) from the code checkout.
  - It checks out the commit in the live worktree and runs `npm ci` if the lockfile changed.
  - It builds the UI, refreshes the systemd unit if the deployed commit's
    `deploy/finance.service.in` changed it (never this checkout's copy, which may be on another
    branch), and restarts.
  - It waits for `/api/health` to report the new commit, and rolls back to the previous commit
    if the build, the restart or the health check fails, or if it is interrupted (Ctrl-C, a closed
    terminal). The unit it replaced is kept as `finance.service.previous` beside it, and a rollback
    puts it back first (with a `daemon-reload`).
- **Check** what is live with `npm run deploy -- --status`; **roll back** with
  `npm run deploy -- <previous commit>`.
  - **Format upgrades:** if a release bumped `FORMAT_VERSION` and migrated `data/` (for example
    v12 → v13), rolling back to an older commit leaves the app able to read but refusing writes
    (`409`) because the data format is newer than that binary understands. Back up the data
    repository before deploying a format bump, and plan to fix forward rather than rolling back.
- **Restart** with `sudo systemctl restart finance`. It does not rebuild: it restarts the deployed
  commit exactly as it was.
- **Data auto-commits land on `main` in the data repository.** If that checkout is on another
  branch or a detached HEAD, the app holds its commits and says why under Settings → Data & git;
  the next change after you switch back commits them all.
- **Real data always needs a login.** A server started on a data directory tracked in git refuses
  to run without one, even on loopback, so other local accounts cannot read your finances from a
  development server. Demo and temporary data need no login.
- **Data tracked in the code's own repository is refused.** That is the layout before code and data
  were split: its commits would land in the code's history. In production the app will not start;
  in development the data is left as it is and nothing is committed (Settings → Data & git says
  why). Move it with `npm run init-data`.
- **A missing data directory is an error in production.** A wrong `FINANCE_DATA_DIR` fails the start
  instead of creating an empty dataset. `FINANCE_INIT_DATA=1` creates one on purpose.
- **Data without its `meta.json` is never taken for a new directory.** The app and `npm run validate`
  stop and change nothing: put the file back from your backup or the data repository's history.

## Setting up

1. **Install and make the data repository:**

   ```bash
   cd ~/dev/finance
   npm ci
   npm run init-data -- ~/dev/finance-data     # prints the .env lines to add
   ```

2. **Give it a login** in the code checkout's `.env`: OIDC (see "Sign-in" below) or a password
   (`npm run set-password`). Add the name the site is reached by to `FINANCE_ALLOWED_HOSTS`.
   `chmod 600 .env`.
3. **Make the live worktree and the service:** `npm run deploy -- --setup`. It creates the
   worktree, writes its `.env` (the login from the code checkout's, plus the data repository's
   paths, which `FINANCE_DATA_REPO` chooses), installs the systemd unit (with `sudo`) and starts it.
   From then on the login lives only in the live worktree's `.env`; change it there and restart.
4. **Put Caddy in front** (see "Caddy").
5. **Give it a name** that resolves only to the machine's private addresses (a DNS record you
   control, or your tailnet's own names).
6. **Check it:** `curl -s http://127.0.0.1:4750/api/health`, then open the site from another device
   on the network.

The app refuses to bind a non-loopback address without a login. Behind Caddy it stays on loopback.

## systemd

`deploy/finance.service.in` is the unit's template; `npm run deploy` fills in the node binary, the
live worktree, the user and the home directory, and installs it as
`/etc/systemd/system/finance.service` whenever the template changes.

- It runs as your user, in the live worktree, with `NODE_ENV=production` and `UMask=0077`.
- It is sandboxed: the operating system is read-only except your home directory, which stays
  writable because the `claude` CLI keeps its login and state there. "Hardening and isolation" below
  closes that too.
  - `/run/docker.sock` is masked (when present at service start), so a service user in the `docker`
    group cannot reach `dockerd`; and so is `/run/user`, your login session's sockets (D-Bus and the
    systemd user manager, an SSH agent, a keyring), any of which would run or sign something as you
    outside the sandbox.
  - `SystemCallFilter=@system-service` leaves out mounting, kernel modules, debugging other processes
    and the like; one of those fails with `EPERM`.
  - `MemoryMax=3G` and `TasksMax=512` are ceilings. A task is a thread: the server has about 30, and each
    `claude` or `agy` run 20 to 25, with 200 to 300 MB. `OOMPolicy=continue` keeps the service up when a
    reading, not the server, is what ran out. Change them in a drop-in (`sudo systemctl edit
    finance`), which a deploy leaves alone.
  - `LimitCORE=0`: a crash leaves no copy of the memory, with your finances in it, on the disk.
- `Restart=on-failure`; logs go to the journal: `journalctl -u finance -f`.

## Hardening and isolation (Options B and C)

The unit as installed (Option A) runs as you, with your whole home directory in reach. A bug in the
app, or in something it runs on a document you were sent, could read your SSH keys or change your shell's
start-up files. Two steps further, both optional and neither done for you:

| | The service can see | What it takes |
|---|---|---|
| **A** (installed) | All of your home, read and write | Nothing |
| **B** | Only the paths you list | A drop-in file, and a `claude` login of its own |
| **C** | Only what a user of its own may read | B, a system user, and moving the data to it |

Do B first and live with it for a few days; C builds on it. Both go in a **drop-in**,
`/etc/systemd/system/finance.service.d/isolation.conf`. `npm run deploy` rewrites only
`finance.service`, so a drop-in outlives deploys, and taking either option back is removing one file.

The examples use `/home/you`, and systemd needs the full paths (`~`, `$HOME` and, in a system unit, `%h`
are not your home). Take a backup first ("Backups"), and have a terminal open on the machine. B's
drop-in was tried with the demo data (start, health check, a data commit, `claude --version`); a reading by
`claude` in it was not. C was run from end to end with demo data (an upload, its data commit, deploys, a deploy that fails, and
back), with a stand-in for `claude`.

### What breaks if you only hide the home directory

Each of these has a line in the drop-ins below.

- **`/api/health` reads `.git`.** At start the server asks git which commit it is
  (`git rev-parse --short HEAD`), and a deploy waits for `/api/health` to say it. The live worktree's
  `.git` is a file that points into the code checkout (`/home/you/dev/finance/.git/worktrees/…`), so the
  code checkout's `.git` must be readable as well. Without it the app runs, but the health check never
  matches and **every deploy rolls back**.
- **Node may be in your home** (`nvm`, `fnm`, `mise`), and so are `claude` (`~/.local/bin/claude`, a link
  into `~/.local/share/claude`) and `agy`.
- **Data commits need an identity, and maybe a key.** Your name and address come from `~/.gitconfig`. If it
  sets `commit.gpgsign=true`, each data commit is signed too, with a key in `~/.ssh` the service can
  no longer read: the commit fails, and Settings → Data & git says so. Turn signing off for the
  service alone (what `git -c commit.gpgsign=false` does, given through the environment, since the app
  runs git itself), or give it a key made only for this.
- **`~/.claude.json` is replaced, not rewritten.** The CLI writes a new file beside it and renames it over
  the old one. A bind mount of that one file cannot be renamed over (`EBUSY`), so bind a **directory**
  that holds both it and `~/.claude`: a home of the service's own.
- **`CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` do not reach the CLI.** The app starts `claude` and
  `agy` with an allow-list of environment variables (`cliEnv`, `src/server/models/env.ts`), so that nothing
  in `.env` leaks into them, and neither is on it. Set in the unit or in `.env`, they do nothing.
  `HOME` is on it, which is why the drop-ins move `HOME` instead. If you would rather use a long-lived
  token, name `CLAUDE_CODE_OAUTH_TOKEN` in the Claude driver's own `cliEnv({ … })` call, never in the shared
  list: `agy` would be given it too.

### Option B: a home with only what it needs

1. **Give the service a home of its own, and log `claude` in there.** `claude` keeps `~/.claude` and
   `~/.claude.json` in it, and your own login is left alone:

   ```bash
   mkdir -p ~/.local/state/finance/home && chmod 700 ~/.local/state/finance/home
   HOME=~/.local/state/finance/home claude     # /login, then /exit
   ```

2. **Give the data repository an identity of its own**, since `~/.gitconfig` will be out of sight:

   ```bash
   git -C ~/dev/finance-data config user.name  "Your Name"
   git -C ~/dev/finance-data config user.email you@example.com
   ```

3. **Write the drop-in** (`sudo systemctl edit finance` opens one, or save it as `isolation.conf`):

   ```ini
   [Service]
   # An empty, read-only /home, /root and /run/user; then only what is listed.
   ProtectHome=tmpfs
   ReadWritePaths=
   # The code at the commit deployed, and the .git it points into (for /api/health).
   BindReadOnlyPaths=/home/you/dev/finance-live
   BindReadOnlyPaths=/home/you/dev/finance/.git
   # Node, if it is in your home (`readlink -f "$(command -v node)"`), and the CLIs.
   BindReadOnlyPaths=-/home/you/.nvm/versions/node
   BindReadOnlyPaths=-/home/you/.local/bin
   BindReadOnlyPaths=-/home/you/.local/share/claude
   # The providers file, if FINANCE_PROVIDERS_FILE is there.
   BindReadOnlyPaths=-/home/you/.config/finance/providers.json
   # Written to: the data repository (data, work area, inbox), and the service's own state.
   BindPaths=/home/you/dev/finance-data
   BindPaths=/home/you/.local/state/finance
   Environment=HOME=/home/you/.local/state/finance/home
   # Antigravity's profile is found from HOME: say where it was.
   Environment=FINANCE_AGY_PROFILE_DIR=/home/you/.local/state/finance/agy
   # Data commits unsigned, whatever a git configuration says. Leave these out if you do not sign.
   Environment=GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false
   ```

   - An inbox, work area or backup folder elsewhere in your home needs a `BindPaths=` line as well.
   - A leading `-` lets the service start when the path is not there. Leave it off the paths it
     cannot do without, so a mistake is an error and not a missing feature.
   - `.env` sits in the live worktree, so it comes with the code. A value there wins over none, but not over
     the drop-in: `process.loadEnvFile` keeps what the environment already has.

4. **Restart and check:**

   ```bash
   sudo systemctl daemon-reload && sudo systemctl restart finance
   curl -s http://127.0.0.1:4750/api/health        # "commit" must be there
   npm run deploy -- --status
   sudo systemd-analyze security finance | tail -1
   ```

   Then in the app: Settings → Models shows Claude available; change something small and see its
   commit in Settings → Data & git; upload a PDF and see it read. `status=226/NAMESPACE` in
   `systemctl status finance` means a path without `-` does not exist.

5. **To go back:** `sudo rm -r /etc/systemd/system/finance.service.d`, `sudo systemctl daemon-reload`,
   `sudo systemctl restart finance`.

### Option C: a user of its own

B still runs as you: what it can see, it reads and writes with your permissions, and it could signal
your other processes. A system user takes that away too. The data then belongs to that user, so you go
through `sudo` to work on it by hand.

1. **Stop the service, and make the user and its directories:**

   ```bash
   sudo systemctl stop finance
   sudo useradd --system --create-home --home-dir /var/lib/finance --shell /usr/sbin/nologin finance
   sudo chmod 700 /var/lib/finance
   sudo install -d -o "$USER" -g finance -m 750 /srv/finance
   ```

2. **Move the live worktree** where that user can reach it. It stays yours, so deploys work as before and
   the service cannot change its own code, only read it:

   ```bash
   git -C ~/dev/finance worktree move ~/dev/finance-live /srv/finance/live
   chmod -R go+rX /srv/finance/live/node_modules /srv/finance/live/dist
   ```

3. **Move the data repository**, whole (its history is the audit trail: copy, check, and only then
   remove the old one):

   ```bash
   sudo cp -a ~/dev/finance-data /var/lib/finance/finance-data
   sudo chown -R finance:finance /var/lib/finance/finance-data
   sudo -u finance git -C /var/lib/finance/finance-data fsck
   ```

   Change `FINANCE_DATA_DIR`, `FINANCE_INBOX_DIR` and `FINANCE_WORK_DIR` in `/srv/finance/live/.env` to the
   new paths, and **then** let the service read that file. Most editors, and `sed -i`, write a new file with your own group, so
   do this again after every edit:

   ```bash
   sudo chgrp finance /srv/finance/live/.env && chmod 640 /srv/finance/live/.env
   ```

4. **Set up git for the user.** Git refuses a repository that belongs to someone else ("dubious
   ownership"), which the live worktree and the `.git` behind it do, and `/api/health` would then have no
   commit:

   ```bash
   sudo -u finance -H git config --global user.name  "Your Name"
   sudo -u finance -H git config --global user.email you@example.com
   sudo -u finance -H git config --global commit.gpgsign false
   sudo -u finance -H git config --global --add safe.directory /srv/finance/live
   sudo -u finance -H git config --global --add safe.directory /home/you/dev/finance/.git
   ```

   To go on signing data commits, make this user a key of its own (`ssh-keygen` as `finance`) instead of
   the third line. Never give it yours.

5. **Log `claude` in as that user.** It uses your copies of Node and `claude`, which the drop-in shows it read-only. Your home is
   closed to it otherwise, so sign in through the same view. Its own home is a real directory, so `~/.claude.json` is replaced
   without trouble:

   ```bash
   as_finance() { sudo systemd-run --quiet --wait --pty -p User=finance -p ProtectHome=tmpfs \
     -p BindReadOnlyPaths="$HOME/.local/bin $HOME/.local/share/claude" -E HOME=/var/lib/finance \
     -E PATH="$HOME/.local/bin:/usr/bin:/bin" --working-directory=/var/lib/finance "$@"; }
   as_finance ~/.local/bin/claude                                          # /login, then /exit
   as_finance ~/.local/bin/agy acp --gemini-dir /var/lib/finance/agy --login   # if you use it
   ```

6. **Write the drop-in**, in place of B's:

   ```ini
   [Service]
   User=finance
   Group=finance
   ProtectHome=tmpfs
   ReadWritePaths=
   ReadWritePaths=/var/lib/finance
   # The one thing of yours it reads: the .git behind the live worktree. (Under tmpfs the directories
   # above it can be passed through, whatever the mode of your real home.)
   BindReadOnlyPaths=/home/you/dev/finance/.git
   BindReadOnlyPaths=-/home/you/.nvm/versions/node
   BindReadOnlyPaths=-/home/you/.local/bin
   BindReadOnlyPaths=-/home/you/.local/share/claude
   Environment=HOME=/var/lib/finance
   Environment=FINANCE_AGY_PROFILE_DIR=/var/lib/finance/agy
   ```

7. **Tell your own tools where things went.** Every deploy reads this file:

   ```bash
   printf 'FINANCE_LIVE_DIR=/srv/finance/live\nFINANCE_DATA_REPO=/var/lib/finance/finance-data\n' > ~/.config/finance/deploy.env
   ```

   - The leak guard reads the data as you (`dataDir` in `~/.config/finance/leak-guard.json`). Without it, it
     says it is on patterns only. Give yourself read access and nothing more:
     `sudo setfacl -m u:you:x /var/lib/finance` and
     `sudo setfacl -R -m u:you:rX -m d:u:you:rX /var/lib/finance/finance-data/data`. Point `dataDir` at the new path.
   - The nightly backup must run as `finance` or root.
   - `npm run validate` and `npm run records` need `sudo -u finance` and that user's Node.

8. **Start it with a deploy** of the commit it was on, which also writes the new paths into the unit. A plain start would look
   for the old folder:

   ```bash
   sudo systemctl daemon-reload
   cd ~/dev/finance && npm run deploy -- "$(git -C /srv/finance/live rev-parse HEAD)"
   ```

   **Check** as in B, step 4, and that it is who you think: `systemctl show finance -p User`.
   Remove the old `~/dev/finance-data` only when a backup of the new one has been restored somewhere.

9. **To go back:** stop the service, remove the drop-in and `~/.config/finance/deploy.env`, move the two directories back
   (`git worktree move`, and `sudo cp -a` then `chown -R you:you`), put the old paths back in `.env` with your own group and mode
   600, and deploy the same commit as in step 8.

## Caddy

`deploy/Caddyfile.example` is a site block to adapt: your name, and the addresses to bind (the
machine's addresses on the private network, so nothing else can reach it). It keeps the `Host`
header (the app allow-lists it and checks `Origin` against it), never buffers the server-sent event
stream, allows uploads of up to 250 MB and sets the usual security headers.

A certificate for a name only your network can reach needs a DNS challenge, through your DNS
provider's Caddy module, or your network's own certificates (Tailscale issues them for `*.ts.net`
names). Validate before reloading: `sudo caddy validate --config /etc/caddy/Caddyfile`.

## Sign-in

One user, `FINANCE_USERNAME`, signs in one of two ways; a server uses exactly one.

- **OpenID Connect**, when `FINANCE_OIDC_CLIENT_ID` is set (authorization code with PKCE, state and
  nonce; `src/server/oidc.ts`):

  ```
  FINANCE_USERNAME=you
  FINANCE_ALLOWED_HOSTS=finance.example.com
  FINANCE_OIDC_ISSUER=https://auth.example.com     # required: there is no default
  FINANCE_OIDC_NAME=Example ID                     # what "Sign in with …" says (default: the issuer's host)
  FINANCE_OIDC_CLIENT_ID=…
  FINANCE_OIDC_CLIENT_SECRET=…                     # add it with an editor, not on the command line
  FINANCE_OIDC_ALLOWED_EMAILS=you@example.com
  # optional: FINANCE_OIDC_REDIRECT_URI (default https://<first allowed host>/api/auth/oidc/callback)
  ```

  - Register a confidential client with that redirect URI and the scopes `openid profile email`.
    The ID token's signing algorithm is taken from the provider's discovery document (RS256 when
    offered).
  - A signed-out visit to any page goes to the provider and comes back to the page it asked for.
  - Two gates: the provider may limit who reaches the client at all, and the app then admits only a
    verified address on `FINANCE_OIDC_ALLOWED_EMAILS`, as `FINANCE_USERNAME`.
  - Password sign-in is refused while OIDC is configured. Signing out of the app does not sign you
    out of the provider.
  - **Signing out of the provider can sign you out of the app** (optional; OpenID Connect Back-Channel
    Logout 1.0). Without it a session here goes on until it ends by itself. If your provider supports it, give the
    client this back-channel logout URL (`backchannel_logout_uri` in its registration):

    ```
    https://finance.example.com/api/auth/oidc/backchannel-logout
    ```

    - There is nothing to set in the app: it answers whenever OIDC is configured.
    - The provider's server calls it, not your browser, so that server must be able to reach the app at a name on
      `FINANCE_ALLOWED_HOSTS`. If the app is on a private network, the provider has to be on it too.
      Even then, some providers refuse a callback URL at a private or tailnet address, and the
      notice needs an endpoint they accept and can reach.
    - It ends every session from before you signed out there, on every device. A notice that arrives late leaves alone a
      session begun since. `sub` alone is enough, so the provider need not send a session id
      (`backchannel_logout_session_required` can stay off).
    - It answers 200 when nothing is left to end, and 400 to a token it refuses; `journalctl -u finance` says why. A
      clock more than a minute out is one reason. A 503 asks the provider to send the notice again: its discovery
      document or signing keys could not be had, or the sign-out could not be saved.
  - The sign-in page explains a failure in a sentence; `journalctl -u finance` has the detail. "Not
    with an account that can use" it: the address is not on the list, or not verified. "Couldn't
    be verified": the client secret is wrong, or the redirect URI does not match the registration
    exactly. "Took too long": more than 10 minutes at the provider, or two tabs.
- **A password** otherwise: `npm run set-password` stores a scrypt hash in `.env`. Sign-in is
  throttled at 10 failures per client and 50 in total per 15 minutes, counted as each attempt starts,
  so sending many together gains nothing.

A session lasts 14 days unused, and 30 days from signing in however much it is used. **Signing out
signs out every device**: it moves on a number kept in the work area (`session-generation`) that every
session carries, so a copied cookie is refused too. With OIDC, the first start of a version with back-channel logout
signs everyone out once, so that every session is one the provider can end.

Changing the password, the OIDC client or the allowed addresses signs everyone out, as does a new
`FINANCE_SESSION_SECRET`.

## The demo in a codespace

The README's "Open in GitHub Codespaces" button runs the demo in the visitor's own codespace
(`.devcontainer/`): `npm ci` when it is created, then `npm run demo` on `127.0.0.1:4770` in a terminal
each time the editor attaches (`postAttachCommand`: Codespaces kills what a `postStartCommand`
leaves running in the background), with port 4770 forwarded and opened in the browser. Closing that
terminal stops the demo; `bash .devcontainer/start-demo.sh` starts it again. It
has no prebuilds, so it costs the repository nothing; no Claude, no local model and no real data.

GitHub's port forwarding reaches the app on loopback, with `Host: localhost:4770`, the codespace's
address in `X-Forwarded-Host`, and `X-Forwarded-For`/`-Proto`. So the app sees a proxied request,
which needs a login, and the cookie stays `Secure`. It also rewrites the `Origin` of the page's own
requests to `http://localhost:4770` (other origins pass through unchanged), which the CSRF check
would refuse. The devcontainer sets `FINANCE_DEMO_CODESPACE=1` for both (`src/server/codespace.ts`):

- **A throwaway login.** User `demo` with a random password, made at each start, kept in memory
  only, and shown on the sign-in page with a "Fill in" button. Anyone who can open the page can
  read it: the data is invented, and the port is private to the codespace's owner unless they make
  it public.
- **The proxy's Origin.** The CSRF check also accepts an `Origin` of `http://` + the `Host`, on a
  proxied request to a loopback `Host`. The `x-finance-csrf` header is still required, and every
  other guard is unchanged: `FINANCE_ALLOWED_HOSTS` stays empty, because the proxy never sends the
  public host as `Host`.

The app refuses to start with `FINANCE_DEMO_CODESPACE=1` unless the data already exists, is not
tracked in git, and its directory's name contains `demo`, and unless no login of its own
(`FINANCE_USERNAME`, `FINANCE_PASSWORD_HASH`, `FINANCE_OIDC_CLIENT_ID`) is set. Never set it
anywhere else.

`FINANCE_PUBLIC_DEMO=1` is a different mode, for a demo open to the public with no sign-in and nothing to
change ([HOSTED_DEMO.md](HOSTED_DEMO.md)). Never set it on a server with your data: it refuses to start there.

## Agent access

Agents (a Claude Code session on the server, a script) use the live API with a token, without you
in the loop.

1. **Make a token** in Settings → Agent access: name it, tick what it may change, and choose when it
   expires (7, 30 or 90 days, or a year). It is shown once.
2. **Keep it where the helper looks:**

   ```bash
   mkdir -p ~/.config/finance && (umask 077; cat > ~/.config/finance/token)   # paste, Enter, Ctrl-D
   ```

3. **Use it** with the helper, which never prints the token:

   ```bash
   npm run -s api -- GET /imports                     # the imports waiting for review
   npm run -s api -- POST /proposals @proposal.json   # propose a fix (you apply or dismiss it)
   npm run -s api -- PUT /imports/<id>/draft @draft.json
   ```

   - The token comes from `FINANCE_TOKEN` or `~/.config/finance/token`; the server from
     `FINANCE_API_URL` (default `http://127.0.0.1:4750`).
   - By hand, send `Authorization: Bearer <token>`, plus `x-finance-csrf: 1` on anything that
     changes something.
   - In a Claude Code session the helper also sends `X-Agent-Session`, so the Agent sessions page
     groups a session's requests.

**What a token can do:** read every `GET` under `/api` always; and, by scope, import upkeep
(reprocess, refresh, choose the account, edit a draft, link transfer legs), agent records
(research, instruments, insights, proposed fixes, Ask feedback), and jobs (start, rerun, cancel,
while agents are on). No token can commit, dismiss or discard an import, upload files, change
transactions, balances, figures, accounts, rules or settings, apply a proposed fix, or make tokens.
A new route is closed to tokens until it is added to the list in `src/server/tokens.ts`. Only a
hash of each token is kept, in the work area, with a log of every use; the audit log shows what
each changed.

## The local model service (optional)

Work you set to the local model in Settings → Models goes to an OpenAI-compatible service of your
own (`src/server/inference.ts`): `INFERENCE_BASE_URL` and `INFERENCE_API_KEY` in the live `.env`
(and the code checkout's, for `npm run eval`). Nothing sent to it should leave your machines. Plain
`http://` is only for an address on them (loopback, private or tailnet, or a name that resolves to one);
anywhere else it must be `https://`, or nothing is sent.
Without them, that work waits, and Settings → Models says why.

## Antigravity and extra model providers (optional)

Counting House can also use **Antigravity (`agy`)** via the Agent Client Protocol (ACP) and any
extra OpenAI-compatible, Anthropic-compatible, or ACP providers you declare. External destinations
are off for personal data until you explicitly enable them in **Settings → Models → External
destinations allowed for personal data**.

### Antigravity (`agy` ACP)

1. **Authenticate an isolated profile once** (never share `~/.gemini` with interactive coding
   sessions so statements and summaries cannot bleed across):

   ```bash
   mkdir -p ~/.local/state/finance/agy && chmod 700 ~/.local/state/finance/agy
   agy acp --gemini-dir "$HOME/.local/state/finance/agy" --login
   ```

   Override the location or binary with `FINANCE_AGY_PROFILE_DIR` / `FINANCE_AGY_BIN` if needed.
   This directory holds only OAuth credentials and app-managed security config (ephemeral
   conversations, brain files and summaries are deleted after each run); treat it as throwaway
   host state and exclude it from git backups.
2. **Allow the destination in Settings → Models.** Turn on *Allow sending personal data to Google
   (Antigravity)* before assigning personal tasks to Antigravity. On first personal use (and
   whenever `agy` updates its version), Counting House runs an automated security canary verifying
   that an outside-scratch file read, a command and a web search are each refused before any
   personal data is sent. If one of the three was not seen to be refused, nothing is sent, and the error
   names it.

### Declarative providers (`FINANCE_PROVIDERS_FILE`)

To add OpenAI, Gemini API, OpenRouter, Ollama, vLLM, LiteLLM, or another ACP agent without code
changes, point `FINANCE_PROVIDERS_FILE` in `.env` at a JSON file **outside** `FINANCE_DATA_DIR`
(e.g. `~/.config/finance/providers.json`, `0600`). API keys are referenced by environment variable
name only (`apiKeyEnv`); raw secrets are rejected. Locality (`local` vs `external`) is derived
strictly from each endpoint's URL. An external endpoint must be `https://`: plain `http://` is only for
loopback, private and tailnet addresses, or a name on your own network (`box`, `box.local`,
`box.example.ts.net`) that resolves to one.

```json
{
  "providers": [
    {
      "id": "openai",
      "label": "OpenAI",
      "driver": "openai-compat",
      "baseUrl": "https://api.openai.com/v1",
      "destination": "OpenAI",
      "apiKeyEnv": "OPENAI_API_KEY"
    },
    {
      "id": "ollama",
      "label": "Ollama (local)",
      "driver": "openai-compat",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "reasoning": "toggle"
    }
  ]
}
```

## Trading 212 live feed (optional)

Counting House runs the same without it. Set up, it reads the value, cash, holdings and money paid
in of one Invest or Stocks ISA account at Trading 212 from Trading 212's public API
(`src/server/feeds/`): today's estate value and the account's value are then what Trading 212 says
now, and about one reading an hour is recorded as a valuation.

1. **Make a key** in the Trading 212 app: Settings → API → Generate API key. Tick only the
   permissions for reading account data, the portfolio and the history (no orders, no pies), and
   limit it to your server's public IP address. You get a key and a secret. Without the history
   permission the feed still reads the value, but not what was paid in. Reading your filled orders for
   review needs the history of orders too: permission to see them, never to place one.
2. **Put them in the live `.env`** and restart the service:

   ```bash
   FINANCE_T212_API_KEY=…
   FINANCE_T212_API_SECRET=…
   ```

   Put them on the live server only, not a development checkout: Trading 212's rate limits are per
   account, so two servers reading one account share them. To try it first, set
   `FINANCE_T212_ENV=demo` with a key made in Trading 212's practice mode.
3. **Link the account.** Readings belong to the open account at institution `trading-212` whose last
   4 digits match the account number Trading 212 gives. `FINANCE_T212_ACCOUNT` names it outright:
   the app's account id, or Trading 212's account number, of which only the last 4 digits are kept
   (one key reads one account). Settings → Feeds & market data says which, or why none.

How it reads:

- Every 15 seconds while a page of the app is open and visible (the browser says so every 30
  seconds; opening the app takes a reading at once if the latest is older than that), every 15
  minutes on weekdays from 07:00 to 22:00 UK time, and every 3 hours otherwise. The
  `FINANCE_T212_*_SECONDS`/`_MINUTES` settings in `.env.example` change these. A reading is two
  requests (the account summary, 1 allowed per 5 seconds, and the positions, 1 per second); the cash
  movements are read in full once, then their newest page at most hourly.
- Every reading is appended to the work area (`feeds/trading-212/<yyyy-mm>.jsonl`, with the cash
  movements in `cash-movements.json`; in the backup with the rest of it). A reading is about 0.5 KB
  plus 0.2 KB a holding.
- **What it writes to your data.** About one reading an hour in market hours, plus the close after
  21:00 UK time, is recorded as a valuation with the time it was read, and as the day's holdings,
  and committed straight away: the one thing written to `data/` without your review. A reading
  that looks wrong (a value of nothing, investments with no holdings, a jump no money paid in
  explains) is held back, and Settings → Feeds & market data says so. A year of hourly valuations is about
  2.5 MB of files and 20–25 MB of git history (packed). Delete any of them like any other balance.
- **Today's figures.** The latest reading that passed its checks, read in the last hour, is the
  account's value today: in the estate value on the Overview ("Includes … live"), on the account's
  page (with the recorded value beside it), in Accounts and on Investments. Past days, charts,
  agents and Ask use the recorded values.
- **Your filled orders**, only when you ask (Settings → Feeds & market data → Sync order history, or
  `POST /api/feeds/trading-212/orders/sync`), become an import
  that waits for your review: nothing of them is recorded until you commit it.
- Failures back off up to an hour; a refused key waits an hour; a rate limit waits for its reset.
  Settings → Feeds & market data shows the last error, and the audit log records when the feed starts
  working or fails.
- Only the key goes to Trading 212, as HTTP Basic auth; it is never logged. Only the last 4 digits
  of the account number are kept.

## Public market data (optional)

Daily exchange rates and daily fund and ETF prices, off until you turn each on in Settings → Feeds &
market data. There is no key to set up and nothing to add to `.env`.

- Exchange rates come from Frankfurter (`api.frankfurter.dev`), and prices from Yahoo Finance
  (`query1.finance.yahoo.com`). If the server's outbound traffic is filtered, allow those two hosts.
- Nothing is asked for until you press **Refresh market data**: there is no timer.
- A request carries a currency code, or a fund's ISIN or ticker, and the dates asked for: never how much
  you hold, a balance or a name. The provider does see your server's IP address and which funds it asks
  about.
- What comes back is stored as research, with its source and date.

## Backups

A `git bundle` alone is not a full backup. It holds only what is committed to git, so it leaves out:

- your original documents, when *Keep original documents in git* is off (Settings → Data & git);
- any change not committed yet, such as those made while *Commit changes automatically* is off;
- the work area (imports waiting for review, the audit log) and the inbox, which are never in git.

Documents kept out of git are not counted as uncommitted changes, so nothing in the app warns you. Copy
the files as well as the history, whatever your settings are.

### Make one

Stop the app first, so that nothing changes while you copy. The paths are the examples from "The layout".

```bash
sudo systemctl stop finance
umask 077                                        # only you can read the copies
B=~/finance-backup-$(date +%F)
mkdir "$B" && cd ~/dev/finance-data
git bundle create "$B/history.bundle" --all      # every data commit
cp -a data .work inbox "$B/"                     # the files as they are now
cp -a .git/hooks/pre-push "$B/pre-push"          # the hook that refuses pushes
cp -a .git/config "$B/git-config"                # the name and email on data commits, if set here
cp -a ~/dev/finance-live/.env "$B/env"           # the live settings, with their secrets
```

If `.env` names a file or folder kept elsewhere, such as `FINANCE_PROVIDERS_FILE` or your own
`FINANCE_WORK_DIR` or `FINANCE_INBOX_DIR`, copy that too. After option C, use its paths and run these
commands as root.

### Check it

Do this in the same terminal, before you start the app again. It restores the backup into a new folder
and compares the two. `mktemp` makes that folder in `/tmp`, which can be a small one in memory: with many
documents, use `R=$(mktemp -d -p ~)` for one on disk.

```bash
R=$(mktemp -d)
git clone "$B/history.bundle" "$R/finance-data"
git -C "$R/finance-data" remote remove origin    # the clone's link to the bundle
rm -r "${R:?}/finance-data/data"                 # the committed copy; the files replace it
cp -a "$B/data" "$B/.work" "$B/inbox" "$R/finance-data/"
cp -a "$B/pre-push" "$R/finance-data/.git/hooks/pre-push"
cp -a "$B/git-config" "$R/finance-data/.git/config"

for d in data .work inbox; do diff -r ~/dev/finance-data/$d "$R/finance-data/$d" && echo "$d: the same"; done
git -C ~/dev/finance-data rev-parse HEAD; git -C "$R/finance-data" rev-parse HEAD
cd ~/dev/finance && FINANCE_DATA_DIR="$R/finance-data/data" npm run validate
```

The backup is complete when:

- each of the three folders says `the same`, with no difference listed;
- the two commit ids match;
- `npm run validate` ends with `valid`.

The test copy can be read like the original, so delete it. Then start the app:

```bash
rm -rf "${R:?}"
sudo systemctl start finance
```

### Keep it

Encrypt the backup folder before it leaves the machine, and keep the key somewhere else: the folder holds
your finances and your sign-in secrets. Delete the unencrypted copy once you have opened the encrypted
one. Keep a few generations, and try a restore from an encrypted copy now and then. The data repository
has no remote on purpose: never push it anywhere.

### Restore it

Set `B` to the decrypted backup folder. The second line keeps any data repository already there, under
another name.

```bash
sudo systemctl stop finance
[ ! -e ~/dev/finance-data ] || mv ~/dev/finance-data ~/dev/finance-data.before-restore
umask 077                                        # only you can read what is made here
git clone "$B/history.bundle" ~/dev/finance-data
cd ~/dev/finance-data && chmod 700 .
git remote remove origin
rm -r ~/dev/finance-data/data                    # the committed copy; the files replace it
cp -a "$B/data" "$B/.work" "$B/inbox" ~/dev/finance-data/
cp -a "$B/pre-push" .git/hooks/pre-push
cp -a "$B/git-config" .git/config
cp "$B/env" ~/dev/finance-live/.env && chmod 600 ~/dev/finance-live/.env
```

Then, before you start the app:

- **The name on data commits.** On a new machine, give git a name and email if it has none. After option B,
  `git config --local --list` in the data repository should show both; if not, repeat its step 2.
- **After option C,** use its paths, and give everything back to the app's user:
  `sudo chown -R finance:finance /var/lib/finance/finance-data`. Its `.env` keeps the group and mode of
  step 2, and a new machine needs its git set up again (step 4).

Start the app (`sudo systemctl start finance`), and look at Settings → Data health.

## Operations

- **Logs:** `journalctl -u finance -f`.
- **Agent sessions** (`/sessions`): what every Claude run did, with its transcript. They hold
  document contents, so they stay in the work area: never in git. Transcripts are kept 90 days, up
  to 10 MB each and 1 GB together (`FINANCE_TRANSCRIPT_DAYS`, `FINANCE_TRANSCRIPT_MAX_MB`,
  `FINANCE_TRANSCRIPTS_TOTAL_MB`).
- **Audit log:** Settings → Audit log, from the work area's `audit/`. On a tailnet, device names
  come from the local `tailscale whois`; `FINANCE_AUDIT_DEVICES=0` turns that off.
- **Update:** commit to `main` in the code checkout, then `npm run deploy`.
- **Backups:** every night, encrypted and off the machine. What to copy, and how to check it, is in
  [Backups](#backups).
- **Sign everyone out:** sign out on any device; or, if you cannot sign in, change `FINANCE_SESSION_SECRET` in the live `.env` (or delete the work
  area's `session-secret` if it is not set) and restart. Agent tokens are separate: revoke them in
  Settings → Agent access, or delete the work area's `agent-tokens.json` and restart.
- **Remove the service:** `sudo systemctl disable --now finance`, `git worktree remove
  ~/dev/finance-live`, and take the site block out of Caddy's configuration.
