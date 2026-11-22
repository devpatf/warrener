#!/usr/bin/env bash
# Remove the lab's containers, networks and volumes on both hosts (images and compose files stay).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
on_labedge "cd $REMOTE_DIR/labedge 2>/dev/null && $DC down -v -t 3 || true"
on_labhub "cd $REMOTE_DIR/labhub 2>/dev/null && $DC --profile gateway down -v -t 3 || true"
for h in "$LABHUB" "$LABEDGE"; do
  ssh -o BatchMode=yes "$h" "docker ps -a --filter label=com.docker.compose.project=warrener-lab -q | wc -l; docker network ls --filter name=warrener-lab -q | wc -l" \
    | paste -sd' ' | awk -v h="$h" '{print h ": containers=" $1 " networks=" $2}'
done
# give ports 3300/51820 back to the CD staging stack (deploy/README.md), if it exists
on_labhub "cd $STAGING_DIR 2>/dev/null && docker compose -p warrener-staging start >/dev/null 2>&1 && echo 'staging restarted' || true"
rm -f "$STATE/cookies" "$STATE/api-key" "$STATE/machine-key" "$STATE/out"
