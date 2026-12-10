#!/usr/bin/env bash
# Build, ship and provision the cross-host lab (see README.md).
#   test/lab/up.sh            # full: build images, deploy, fresh database, provision via API/CLI
#   SKIP_BUILD=1 test/lab/up.sh
#   SETUP=browser test/lab/up.sh   # stop once the server is up: create the admin in the setup page
#                                  # (npx playwright test -c test/e2e --project setup), then
#   RESUME=1 test/lab/up.sh        # continue provisioning with that admin
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ "${RESUME:-0}" = 1 ] && SKIP_BUILD=1
if [ "${SKIP_BUILD:-0}" != 1 ]; then
  log "building images (Go compile under the machine-wide lock)"
  V="lab-$(git -C "$REPO" rev-parse --short HEAD)"
  "$REPO/scripts/with-go-lock" sudo docker build -q -f "$REPO/deploy/wrn.Dockerfile" --build-arg VERSION="$V" --build-arg COMMIT="$(git -C "$REPO" rev-parse --short HEAD)" -t warrener/wrn:lab "$REPO"
  "$REPO/scripts/with-go-lock" sudo docker build -q -f "$REPO/deploy/server.Dockerfile" --build-arg VERSION="$V" --build-arg COMMIT="$(git -C "$REPO" rev-parse --short HEAD)" -t warrener/server:lab "$REPO"
  sudo docker build -q -f "$LAB_DIR/node.Dockerfile" -t warrener-lab/node:latest "$LAB_DIR"
  (cd "$REPO/go" && CGO_ENABLED=0 ../scripts/go build -trimpath -o bin/wrn ./cmd/wrn)
  log "shipping images"
  sudo docker save warrener/server:lab warrener-lab/node:latest | gzip -1 | on_labhub 'gunzip | docker load -q'
  sudo docker save warrener-lab/node:latest | gzip -1 | on_labedge 'gunzip | docker load -q'
fi

if [ "${RESUME:-0}" != 1 ]; then
  log "copying compose files"
  on_labhub "mkdir -p $REMOTE_DIR/labhub"; on_labedge "mkdir -p $REMOTE_DIR/labedge"
  scp -q "$LAB_DIR/labhub/compose.yml" "$LABHUB:$REMOTE_DIR/labhub/compose.yml"
  scp -q "$LAB_DIR/labedge/compose.yml" "$LABEDGE:$REMOTE_DIR/labedge/compose.yml"

  log "fresh start (down -v on both hosts; the CD staging stack on labhub is stopped — same ports)"
  on_labhub "cd $STAGING_DIR 2>/dev/null && docker compose -p warrener-staging stop -t 5 >/dev/null 2>&1 || true"
  on_labedge "cd $REMOTE_DIR/labedge && $DC down -v -t 3 >/dev/null 2>&1 || true"
  on_labhub "cd $REMOTE_DIR/labhub && $DC --profile gateway down -v -t 3 >/dev/null 2>&1 || true"
  rm -f "$STATE/cookies" "$STATE/api-key" "$STATE/admin-password" "$STATE/machine-key"
  on_labhub "cd $REMOTE_DIR/labhub && printf 'MASTER_ENCRYPTION_KEY=%s\nJWT_SECRET=%s\nLAB_HOST=%s\n' \
    \"\$(head -c32 /dev/urandom | base64)\" \"\$(head -c48 /dev/urandom | base64 | tr -d '\n')\" $LABHUB_IP > .env && chmod 600 .env \
    && $DC up -d postgres server"
fi
retry 60 curl -fsS "$SRV/api/v1/health"; echo
admin_password >/dev/null   # generated once per fresh start; the browser e2e signs in with it

if curl -fsS "$SRV/api/v1/setup/status" | grep -q '"needsSetup":true'; then
  if [ "${SETUP:-api}" = browser ]; then
    log "server is up and waiting for its first admin: run"
    echo "    npx playwright test -c test/e2e --project setup    # setup page, $ADMIN_EMAIL"
    echo "    RESUME=1 test/lab/up.sh"
    exit 0
  fi
  log "first admin via POST /api/v1/setup"
  curl -fsS -c "$STATE/cookies" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$ADMIN_EMAIL\",\"displayName\":\"Lab Admin\",\"password\":\"$(admin_password)\"}" "$SRV/api/v1/setup" >/dev/null
else
  log "server already has an admin: signing in"
  web_login
fi
web POST /api-keys -d '{"name":"lab","scopes":["read","write","admin"]}' | jq -r .token > "$STATE/api-key"
grep -q '^wrn_' "$STATE/api-key" || die "no API key"

log "networks, keys (wrn admin CLI against $SRV)"
adm network create lab --name Lab --color teal
adm network create office --name Office --color violet --device-session-ttl 5m
GWK=$(adm key create --kind gateway --name gw1 --json | jq -r .token)
MK=$(adm key create --network lab --name lab-machines --tags client,server,router,exit --reusable --expires 7d --json | jq -r .token)
echo "$MK" > "$STATE/machine-key"

log "gateway on labhub (enrolls with the wgk_ key)"
on_labhub "cd $REMOTE_DIR/labhub && echo GW_KEY=$GWK >> .env && $DC --profile gateway up -d gateway inet"
retry 30 bash -c "curl -fsS -H 'Authorization: Bearer $(cat "$STATE/api-key")' $SRV/api/v1/gateways | jq -e '.items[0].online'"

log "machines on labedge"
on_labedge "cd $REMOTE_DIR/labedge && $DC up -d"
x labedge m1 wrn up --server "$SRV" --key "$MK" --name m1 --tags client --wait 40s
x labedge m2 wrn up --server "$SRV" --key "$MK" --name m2 --tags server --wait 40s
x labedge v4only wrn up --server "$SRV" --key "$MK" --name v4only --tags client --wait 40s
x labedge router wrn up --server "$SRV" --key "$MK" --name router --tags router \
  --advertise-routes 10.201.2.0/24,fd00:201:2::/64 --wait 40s

log "approve routes"
adm route ls
adm route approve 10.201.2.0/24
adm route approve fd00:201:2::/64

log "exit node on labhub (behind a simulated policy-routing VPN), approved, exit profile"
on_labhub "cd $REMOTE_DIR/labhub && $DC --profile gateway up -d exit xinet"
EXIT_DEV=$(retry 10 x labhub exit lab-vpn.sh && x labhub exit lab-vpn.sh)
x labhub exit wrn up --server "$SRV" --key "$MK" --name exit1 --tags exit --advertise-exit --exit-egress "$EXIT_DEV" --wait 40s
retry 15 bash -c "WARRENER_API_KEY=\$(cat $STATE/api-key) $WRN --server $SRV exit-node ls --json | jq -e '.items[]|select(.peerName==\"exit1\")'"
adm exit-node approve exit1
adm exit-profile set web-via-exit1 --rule tcp:80=exit1 --dns-via exit1 --description "web through the lab exit node"
adm exit-profile ls

log "policies (wrn policy apply -f)"
adm policy apply -f "$LAB_DIR/policies.yaml"
adm policy ls

log "device 'laptop' (device code flow, approved through an admin web session)"
"$LAB_DIR/device-login.sh"

log "lab is up — run test/lab/verify.sh"
