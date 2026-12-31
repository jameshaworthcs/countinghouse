#!/usr/bin/env bash
# Run the hosted demo's image as its host should (docs/HOSTED_DEMO.md, "Container"), with no network at all,
# and check that it starts, serves, refuses changes and stays inside its memory. CI runs it before the image
# is pushed.
#
#   bash deploy/demo/smoke.sh <image>
set -euo pipefail
image=${1:?usage: smoke.sh <image>}
name="countinghouse-demo-smoke-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT

limits=(--read-only --tmpfs /demo:size=64m,mode=1777,noexec,nosuid,nodev --network none
  --cap-drop ALL --security-opt no-new-privileges --memory 512m --memory-swap 512m --cpus 0.5 --pids-limit 64)
fail() { echo "smoke: $*" >&2; docker logs --tail 20 "$name" >&2 || true; exit 1; }

# With a key set it must stop, and not repeat the key. The key is invented.
if out=$(docker run --rm "${limits[@]}" -e ANTHROPIC_API_KEY=invented-value "$image" 2>&1); then
  fail "it started with a model provider's key set"
fi
grep -q 'unset ANTHROPIC_API_KEY' <<<"$out" || fail "it stopped for another reason: $out"
! grep -q invented-value <<<"$out" || fail "it printed the key"

started=$(date +%s)
docker run -d --name "$name" "${limits[@]}" "$image" >/dev/null
healthy() {
  local from=$(date +%s)
  until [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ]; do
    [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || fail "it stopped"
    [ $(($(date +%s) - from)) -lt 90 ] || fail "it was not healthy in 90 seconds"
    sleep 1
  done
}
healthy
echo "healthy after $(($(date +%s) - started)) s"

docker exec -i "$name" node --input-type=module - <<'JS' || fail "a check failed"
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
const get = (p, init) => fetch(`http://127.0.0.1:4770${p}`, init);
const visitor = { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' };
const boot = await (await get('/api/bootstrap', { headers: visitor })).json();
assert.equal(boot.publicDemo, true);
assert.equal(boot.profile.name, 'Jo Bloggs');
assert.ok(boot.accounts.length > 5);
const page = await (await get('/accounts')).text();
assert.match(page, /<div id="root">/);
assert.doesNotMatch(page, /noindex/);
for (const m of page.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) assert.equal((await get(m[1])).status, 200, m[1]);
for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await get('/api/rules', { method, headers: visitor })).status, 403);
assert.equal((await get('/api/audit')).status, 404);
assert.doesNotMatch(await (await get('/api/system')).text(), /\/(app|demo|home)\b/);
assert.throws(() => writeFileSync('/app/x', ''), /EROFS|EACCES/);
assert.notEqual(process.getuid(), 0);
// The heavier reads, 20 at a time.
const reads = ['/api/summary', '/api/projections', '/api/transactions', '/api/spending', '/api/investments', '/api/estate', '/api/self-assessment', '/api/planning/defaults'];
for (let i = 0; i < 8; i++) for (const r of await Promise.all(Array.from({ length: 20 }, (_, n) => get(reads[(i + n) % reads.length])))) { assert.equal(r.status, 200, r.url); await r.arrayBuffer(); }
JS

peak=$(docker exec "$name" cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo 0)
echo "most memory used: $((peak / 1048576)) MB of 512"
[ "$(docker inspect -f '{{.State.OOMKilled}}' "$name")" = false ] || fail "it ran out of memory"

# A stop is taken at once, whenever it comes: up and serving, making the data, or starting the server.
stopped() {
  local from=$(date +%s)
  docker stop -t 10 "$name" >/dev/null
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || fail "stopped $1, it had to be killed"
  echo "stops in $(($(date +%s) - from)) s $1"
}
stopped "when serving"
docker start "$name" >/dev/null
sleep 1
stopped "a second after it started"
docker start "$name" >/dev/null
for _ in $(seq 100); do docker top "$name" 2>/dev/null | grep -q 'dist/server/server.js' && break; sleep 0.3; done
stopped "as the server starts"

# Restarting it is the hourly reset: a tmpfs starts empty, so the household is made again.
docker start "$name" >/dev/null
healthy
echo "restarts"
