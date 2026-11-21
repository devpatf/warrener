#!/usr/bin/env bash
# Connect the "laptop" container as a device: `wrn up --device` inside the container prints a user
# code; we approve it like a person would — through an admin web session (cookie + X-Warrener-Client).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
on_labedge "cd $REMOTE_DIR/labedge && $DC exec -T -d laptop sh -c 'wrn up --server $SRV --device --network office --wait 60s >/tmp/up.log 2>&1'"
code=""
for _ in $(seq 1 20); do
  code=$(x labedge laptop sh -c "grep -oE '[A-Z0-9]{4}-[A-Z0-9]{4}' /tmp/up.log | head -1" || true)
  [ -n "$code" ] && break; sleep 1
done
[ -n "$code" ] || die "no device code"
echo "device code: $code"
web_login
web GET "/oauth/device/$code" | jq -c '{clientId, userCode}'
web POST "/oauth/device/$code" -d '{"approve":true}' >/dev/null
retry 30 sh -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T laptop wrn status --json' | jq -e '.state==\"connected\"'"
x labedge laptop wrn status
