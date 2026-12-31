#!/bin/sh
# The demo's container: make the household afresh in memory (a tmpfs at /demo), dated back from today, then
# serve it. Restarting the container is the reset.
#
# This shell stays, and passes a stop on to whichever of the two is running. As the container's first process,
# node would ignore one until the server is up, and the host would wait its 10 seconds and kill it.
set -eu
child=
stop() {
  trap '' TERM INT
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" || true
  fi
  exit 0
}
trap stop TERM INT

node dist/server/demo-data.js --dir=/demo/demo-data --work=/demo/work &
child=$!
wait "$child"
node dist/server/server.js &
child=$!
wait "$child"
