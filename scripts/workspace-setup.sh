#!/usr/bin/env bash
# Make a new worktree or clone ready to work in: dependencies of its own and, through npm's `prepare`,
# the git hooks. Run by t3.json when a coding agent's worktree is made, or by hand. It copies no data and
# no settings: a workspace starts on the demo data (CONTRIBUTING.md, "Coding agents").
set -euo pipefail

# Git sets GIT_DIR and others for what a hook starts. Left set, git commands here, and any test's, would
# act on that repository instead of this one.
for name in "${!GIT_@}"; do unset "$name"; done

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# npm ci empties node_modules: through a link, that would be another checkout's.
if [ -L node_modules ]; then
  echo "workspace-setup: node_modules is a link to another checkout's. Remove the link and run this again." >&2
  exit 1
fi

npm ci --no-audit --no-fund
