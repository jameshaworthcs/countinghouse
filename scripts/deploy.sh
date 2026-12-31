#!/usr/bin/env bash
# Deploy a commit of this repository to the live service (finance.service).
#
#   npm run deploy                  deploy main
#   npm run deploy -- <ref>         deploy a commit, tag or branch
#   npm run deploy -- --setup       first time: create the live worktree and its .env, install the unit
#   npm run deploy -- --status      show what is deployed
#
# How it fits together (docs/SELF_HOSTING.md, "Development and live"):
#   - The service runs from its own worktree of this repository, LIVE_DIR (default ~/dev/finance-live),
#     at a detached commit.
#   - It reads and writes the data repository, DATA_REPO (FINANCE_DATA_REPO, default
#     ~/dev/finance-data, made by `npm run init-data`): its data/, work area and inbox, set in
#     LIVE_DIR/.env. A checkout that still tracks data/ itself is its own data repository, and the
#     live worktree then leaves data/ out (a sparse checkout).
#   - Building, testing or editing code here never touches the live site until you deploy.
#
# A deploy checks out the commit in LIVE_DIR, installs dependencies if the lockfile changed, builds
# the UI, refreshes the systemd unit if that commit's template changed it, restarts, and waits for
# /api/health to report the new commit. If any of it fails, or it is interrupted, it rolls back to the
# previous commit, and to the unit file that was installed before (kept as finance.service.previous).
set -euo pipefail
# The code and its build are not secret, and a service with a user of its own must be able to read them.
umask 022

say() { printf '%s\n' "$*"; }
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

REPO="$(git -C "$(dirname "${BASH_SOURCE[0]}")/.." rev-parse --show-toplevel)"
# Where the live worktree and the data are, when not in the default places, is kept in a file so that every
# deploy finds them, whoever runs it (docs/SELF_HOSTING.md, option C). The environment wins over it.
SETTINGS="${XDG_CONFIG_HOME:-$HOME/.config}/finance/deploy.env"
if [[ -f "$SETTINGS" ]]; then
  while IFS='=' read -r key value || [[ -n $key ]]; do
    case "$key" in
      FINANCE_LIVE_DIR | FINANCE_DATA_REPO) [[ -n "${!key:-}" ]] || export "$key=$value" ;;
      '' | '#'*) ;;
      *) die "$SETTINGS: only FINANCE_LIVE_DIR and FINANCE_DATA_REPO can be set there, not '$key'" ;;
    esac
  done <"$SETTINGS"
fi
LIVE_DIR="${FINANCE_LIVE_DIR:-$HOME/dev/finance-live}"
# A checkout that tracks data/ (the layout before code and data were split) is its own data repository.
if git -C "$REPO" ls-files --error-unmatch -- data/meta.json >/dev/null 2>&1; then
  DATA_IN_REPO=1
  DATA_REPO="${FINANCE_DATA_REPO:-$REPO}"
else
  DATA_IN_REPO=0
  DATA_REPO="${FINANCE_DATA_REPO:-$HOME/dev/finance-data}"
fi
UNIT="${FINANCE_UNIT:-/etc/systemd/system/finance.service}" # elsewhere only in tests
HEALTH=http://127.0.0.1:4750/api/health

# The unit as the commit checked out in LIVE_DIR has it: the commit being deployed, whatever this checkout
# is on (its own template may be another branch's, or half edited).
render_unit() {
  local node_bin
  node_bin="$(dirname "$(command -v node)")"
  sed -e "s#@NODE_BIN@#$node_bin#g" -e "s#@APP_DIR@#$LIVE_DIR#g" -e "s#@USER@#$(id -un)#g" \
      -e "s#@HOME@#$HOME#g" -e "s#@DATA_REPO@#$DATA_REPO#g" "$LIVE_DIR/deploy/finance.service.in"
}

UNIT_REPLACED=0

# These run where a failure is handled (`… || rollback`), where bash does not stop at the first one: each
# step says so itself.
install_unit_if_changed() {
  local rendered
  if [[ ! -f "$LIVE_DIR/deploy/finance.service.in" ]]; then
    say "This commit has no unit template; leaving $UNIT as it is"
    return 0
  fi
  rendered="$(render_unit)" || return 1
  if [[ -f "$UNIT" ]] && [[ "$(cat "$UNIT")" == "$rendered" ]]; then return 0; fi
  say "Installing $UNIT"
  if [[ -f "$UNIT" ]]; then
    sudo cp -p "$UNIT" "$UNIT.previous" || return 1
    UNIT_REPLACED=1
  fi
  # Written beside it and moved over it, so the unit is never half a file.
  printf '%s\n' "$rendered" | sudo tee "$UNIT.new" >/dev/null || return 1
  sudo mv "$UNIT.new" "$UNIT" || return 1
  sudo systemctl daemon-reload || return 1
  sudo systemctl enable finance.service >/dev/null || return 1
}

# Put back the unit this deploy replaced (nothing to do if it did not).
restore_unit() {
  [[ $UNIT_REPLACED == 1 ]] || return 0
  say "Restoring the previous $UNIT"
  sudo cp -p "$UNIT.previous" "$UNIT.new" && sudo mv "$UNIT.new" "$UNIT" && sudo systemctl daemon-reload
}

# Wait until the service reports `want` (a short commit hash) as healthy.
wait_healthy() {
  local want="$1" body=""
  for _ in $(seq 1 60); do
    body="$(curl -fsS "$HEALTH" 2>/dev/null || true)"
    if [[ "$body" == *"\"commit\":\"$want\""* ]]; then return 0; fi
    sleep 1
  done
  say "health: ${body:-no response}"
  return 1
}

build_live() {
  local prev="$1" next="$2"
  if [[ ! -d "$LIVE_DIR/node_modules" ]] || ! git -C "$REPO" diff --quiet "$prev" "$next" -- package-lock.json; then
    say "Installing dependencies (npm ci)…"
    (cd "$LIVE_DIR" && npm ci --no-audit --no-fund --loglevel=error) || return 1
  fi
  say "Building the UI…"
  (cd "$LIVE_DIR" && npm run build --silent >/dev/null)
}

setup() {
  local commit
  commit="$(git -C "$REPO" rev-parse --verify main^{commit})"
  [[ -d "$DATA_REPO/.git" ]] || die "no data repository at $DATA_REPO: make one with 'npm run init-data -- $DATA_REPO', or set FINANCE_DATA_REPO"
  if [[ ! -e "$LIVE_DIR/.git" ]]; then
    say "Creating the live worktree at $LIVE_DIR…"
    git -C "$REPO" worktree add --no-checkout --detach "$LIVE_DIR" "$commit"
    if [[ $DATA_IN_REPO == 1 ]]; then git -C "$LIVE_DIR" sparse-checkout set --no-cone '/*' '!/data/'; fi
    git -C "$LIVE_DIR" checkout --quiet --detach "$commit"
  fi
  if [[ ! -f "$LIVE_DIR/.env" ]]; then
    [[ -f "$REPO/.env" ]] || die "no $REPO/.env to take the login from; run 'npm run set-password' in $LIVE_DIR after setup"
    say "Creating $LIVE_DIR/.env from $REPO/.env plus the live paths (values are not printed)…"
    (
      umask 077
      {
        grep -E '^(FINANCE_USERNAME|FINANCE_PASSWORD_HASH|FINANCE_OIDC_[A-Z_]+|FINANCE_SESSION_SECRET|FINANCE_ALLOWED_HOSTS|ANTHROPIC_API_KEY)=' "$REPO/.env" || true
        printf 'HOST=127.0.0.1\nPORT=4750\n'
        printf 'FINANCE_DATA_DIR=%s/data\nFINANCE_INBOX_DIR=%s/inbox\nFINANCE_WORK_DIR=%s/.work/live\nFINANCE_DATA_BRANCH=main\n' "$DATA_REPO" "$DATA_REPO" "$DATA_REPO"
      } >"$LIVE_DIR/.env"
    )
    chmod 600 "$LIVE_DIR/.env"
  fi
  build_live "$commit" "$commit"
  install_unit_if_changed
  sudo systemctl restart finance.service
  wait_healthy "$(git -C "$REPO" rev-parse --short "$commit")" || die "the service did not come up; see: journalctl -u finance -n 50"
  say "Live worktree ready and serving $(git -C "$REPO" log -1 --format='%h %s' "$commit")"
}

status() {
  [[ -e "$LIVE_DIR/.git" ]] || die "no live worktree at $LIVE_DIR (run: npm run deploy -- --setup)"
  say "Deployed:  $(git -C "$LIVE_DIR" log -1 --format='%h %s (%cr)')"
  say "main:      $(git -C "$REPO" log -1 --format='%h %s (%cr)' main)"
  say "Data:      $DATA_REPO"
  say "Behind by: $(git -C "$REPO" rev-list --count "$(git -C "$LIVE_DIR" rev-parse HEAD)..main") commit(s)"
  say "Health:    $(curl -fsS "$HEALTH" 2>/dev/null || echo 'no response')"
}

case "${1:-}" in
  --setup) setup; exit 0 ;;
  --status) status; exit 0 ;;
  -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
esac

REF="${1:-main}"
[[ -e "$LIVE_DIR/.git" ]] || die "no live worktree at $LIVE_DIR (run: npm run deploy -- --setup)"
NEXT="$(git -C "$REPO" rev-parse --verify "$REF^{commit}" 2>/dev/null)" || die "unknown ref '$REF'"
PREV="$(git -C "$LIVE_DIR" rev-parse HEAD)"
SHORT="$(git -C "$REPO" rev-parse --short "$NEXT")"
[[ -z "$(git -C "$LIVE_DIR" status --porcelain --untracked-files=no)" ]] || die "$LIVE_DIR has local changes; the live worktree must stay clean"

say "Deploying $(git -C "$REPO" log -1 --format='%h %s' "$NEXT") (was $(git -C "$REPO" rev-parse --short "$PREV"))"
# Put the live site back as it was, and stop. Whatever goes wrong or comes up here, it goes on to the end:
# no step stops it, nor a second Ctrl-C, nor a terminal that has gone (nothing left to print to).
SERVICE_TOUCHED=0
rollback() {
  trap '' INT HUP TERM PIPE
  set +e
  say "$1; rolling back to $(git -C "$REPO" rev-parse --short "$PREV")"
  # The unit first: it is what the next restart, or a reboot, would start from.
  restore_unit || say "warning: the previous unit could not be put back; it is at $UNIT.previous"
  if [[ $SERVICE_TOUCHED == 1 ]]; then sudo journalctl -u finance -n 20 --no-pager; fi
  # --force: the worktree was clean when this began, so anything changed in it since is this deploy's.
  git -C "$LIVE_DIR" checkout --quiet --force --detach "$PREV" || say "warning: $LIVE_DIR could not be put back to $PREV; do it by hand: git -C $LIVE_DIR checkout --force --detach $PREV"
  build_live "$NEXT" "$PREV" || say "warning: the previous version did not build cleanly"
  if [[ $SERVICE_TOUCHED == 1 || $UNIT_REPLACED == 1 ]]; then
    sudo systemctl restart finance.service
    wait_healthy "$(git -C "$REPO" rev-parse --short "$PREV")" || say "warning: the previous version is not healthy either"
    die "deploy of $SHORT failed and was rolled back"
  fi
  die "deploy of $SHORT failed; the live site is unchanged"
}
# From here until it is live, being stopped (Ctrl-C, a closed terminal or pipe, a kill) is a failure like any other.
trap 'rollback "Interrupted"' INT HUP TERM PIPE

git -C "$LIVE_DIR" checkout --quiet --detach "$NEXT" || rollback "$LIVE_DIR could not be moved to $SHORT"
build_live "$PREV" "$NEXT" || rollback "The build failed"
install_unit_if_changed || rollback "The unit could not be installed"
SERVICE_TOUCHED=1
if sudo systemctl restart finance.service && wait_healthy "$SHORT"; then
  trap - INT HUP TERM PIPE
  say "Live at $SHORT"
  exit 0
fi
rollback "The new version did not become healthy"
