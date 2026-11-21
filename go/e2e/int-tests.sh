#!/bin/sh
# Server-integrated e2e (run on the test host from /opt/warrener-go-dev).
set -u
cd "$(dirname "$0")"
DC="docker compose -p warrener-go-dev -f compose.server.yml"
SRV=http://172.31.77.10:3300
pass=0; fail=0
ok()   { pass=$((pass+1)); echo "PASS  $1"; }
bad()  { fail=$((fail+1)); echo "FAIL  $1"; }
check(){ name=$1; shift; if "$@" >/tmp/wrn-int.out 2>&1; then ok "$name"; else bad "$name"; sed 's/^/      /' /tmp/wrn-int.out | tail -6; fi; }
deny() { name=$1; shift; if "$@" >/tmp/wrn-int.out 2>&1; then bad "$name (unexpectedly reachable)"; else ok "$name"; fi; }
x()    { svc=$1; shift; $DC exec -T "$svc" "$@"; }
retry(){ i=0; while [ $i -lt 15 ]; do "$@" >/dev/null 2>&1 && return 0; i=$((i+1)); sleep 2; done; "$@"; }
adm()  { $DC exec -T -e WARRENER_API_KEY="$KEY" -e WARRENER_SERVER=$SRV peer-a wrn "$@"; }

[ -f .env ] || printf 'MASTER_ENCRYPTION_KEY=%s\nJWT_SECRET=%s\n' "$(head -c32 /dev/urandom | base64)" "$(head -c48 /dev/urandom | base64 | tr -d '\n')" > .env
$DC up -d pg server peer-a peer-b router laptop lan >/dev/null 2>&1
echo "== server"
check "server healthy" retry x peer-a curl -sf $SRV/api/v1/health
x peer-a sh -c "curl -sf -c /tmp/jar -H 'Content-Type: application/json' -d '{\"email\":\"admin@warrener.local\",\"password\":\"warrener-admin-pw\"}' $SRV/api/v1/auth/login >/dev/null"
KEY=$(x peer-a sh -c "curl -sf -b /tmp/jar -H 'X-Warrener-Client: web' -H 'Content-Type: application/json' -d '{\"name\":\"e2e\",\"scopes\":[\"read\",\"write\",\"admin\"]}' $SRV/api/v1/api-keys" | jq -r .token)
check "admin API key obtained" sh -c "echo '$KEY' | grep -q '^wrn_'"

echo "== admin CLI against the server"
check "wrn network create home"   adm network create home --name Home
check "wrn network ls"            sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn network ls | grep -q home.warrener.internal"
GWK=$(adm key create --kind gateway --name gw1 --json | jq -r .token)
MK=$(adm key create --network home --tags server,client --reusable --expires 1d --json | jq -r .token)
check "wrn key create (gateway + machine)" sh -c "echo $GWK | grep -q ^wgk_ && echo $MK | grep -q ^wek_"
check "wrn key ls"                sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn key ls | grep -q gw1"

echo "== enrollment"
GW_KEY=$GWK $DC --profile gw up -d gw >/dev/null 2>&1
check "gateway enrolled + connected" retry sh -c "$DC exec -T gw wrn status --json | jq -e '.state==\"connected\"'"
check "machine peer-a: wrn up --key"  x peer-a wrn up --server $SRV --key "$MK" --name peer-a --tags client
check "machine peer-b: wrn up --key"  x peer-b wrn up --server $SRV --key "$MK" --name peer-b --tags server
check "router: wrn up --advertise-routes" x router wrn up --server $SRV --key "$MK" --name router --tags server --advertise-routes 10.77.0.0/24
check "route pending"             retry sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn route ls | grep 10.77.0.0/24 | grep -q pending"
check "wrn route approve"         adm route approve 10.77.0.0/24
cat > /tmp/policies.yaml <<P
prune: true
policies:
  - name: a-to-servers-web
    from: [peer:peer-a]
    to: [peer:peer-b]
    services: [tcp:8080, icmp]
  - name: a-to-lan-http
    from: [tag:client]
    to: [route:10.77.0.0/24]
    services: [tcp:80]
P
$DC cp /tmp/policies.yaml peer-a:/tmp/policies.yaml >/dev/null 2>&1
check "wrn policy apply -f"       adm policy apply -f /tmp/policies.yaml
check "wrn policy ls"             sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn policy ls | grep -q a-to-lan-http"
check "wrn policy test allowed"   sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn policy test --from peer:peer-a --to peer-b:8080 | grep -q allowed"
check "wrn policy test denied"    sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn policy test --from peer:peer-b --to peer-a:22 | grep -q denied"

A4=$(adm peer show peer-a --json | jq -r .ipv4); B4=$(adm peer show peer-b --json | jq -r .ipv4); B6=$(adm peer show peer-b --json | jq -r .ipv6)
GW4=$(adm network show home --json | jq -r .network.gatewayIpv4)
echo "   peer-a=$A4 peer-b=$B4 / $B6 gateway=$GW4"
x peer-b sh -c 'mkdir -p /tmp/w && echo b-ok > /tmp/w/index.html && httpd -p 8080 -h /tmp/w && httpd -p 9090 -h /tmp/w' >/dev/null 2>&1

echo "== data plane from the server's maps"
check "a: connected"              retry sh -c "$DC exec -T peer-a wrn status --json | jq -e '.state==\"connected\"'"
check "a: ping gateway"           retry x peer-a ping -c1 -W2 "$GW4"
check "a→b tcp/8080 v4 allowed"   retry x peer-a wget -qO- -T3 "http://$B4:8080/"
check "a→b tcp/8080 v6 allowed"   retry x peer-a wget -qO- -T3 "http://[$B6]:8080/"
deny  "a→b tcp/9090 denied"       x peer-a wget -qO- -T3 "http://$B4:9090/"
deny  "b→a icmp denied"           x peer-b ping -c2 -W2 "$A4"
check "a→LAN via approved route"  retry sh -c "$DC exec -T peer-a wget -qO- -T3 http://10.77.0.10/ | grep -q lan-ok"
check "DNS: peer-b.home.warrener.internal" sh -c "$DC exec -T peer-a dig +short @$GW4 peer-b.home.warrener.internal A | grep -qx $B4"
check "server sees peers online"  retry sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn peer ls --json | jq -e '[.items[]|select(.online)]|length>=3'"
check "policy hits reported"      retry sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn policy ls --json | jq -e '[.items[]|select((.hits//0)>0)]|length>=1'"

echo "== live change via long-poll"
check "wrn peer tag peer-b -server" adm peer tag peer-b -- -server
check "router-tag change keeps a→b (peer selector)" retry x peer-a wget -qO- -T3 "http://$B4:8080/"

echo "== device login (device code flow)"
$DC exec -T -d laptop sh -c "wrn up --server $SRV --device --wait 40s >/tmp/up.log 2>&1"
sleep 3
CODE=$(x laptop sh -c "grep -oE '[A-Z0-9]{4}-[A-Z0-9]{4}' /tmp/up.log | head -1")
check "device code shown ($CODE)" sh -c "[ -n '$CODE' ]"
x peer-a sh -c "curl -sf -b /tmp/jar -H 'X-Warrener-Client: web' -H 'Content-Type: application/json' -d '{\"approve\":true}' $SRV/api/v1/oauth/device/$CODE" >/dev/null
check "device connected with session expiry" retry sh -c "$DC exec -T laptop wrn status --json | jq -e '.state==\"connected\" and .mode==\"device\" and .expiresAt!=null'"
check "device listed as kind=device" sh -c "$DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn peer ls --kind device | grep -q laptop"
check "device: wrn logout"        x laptop wrn logout
check "device: logged_out, wrn0 gone" sh -c "$DC exec -T laptop wrn status --json | jq -e '.state==\"logged_out\"' && ! $DC exec -T laptop ip link show wrn0"
check "server ended the session"  retry sh -c "! $DC exec -T -e WARRENER_API_KEY=$KEY -e WARRENER_SERVER=$SRV peer-a wrn peer ls --kind device --status active | grep -q laptop"

echo "== revocation (401 → teardown)"
check "wrn peer rm peer-b"        adm peer rm peer-b
check "peer-b tore down wrn0"     retry sh -c "! $DC exec -T peer-b ip link show wrn0"
check "peer-b status error"       sh -c "$DC exec -T peer-b wrn status --json | jq -e '.state==\"error\"'"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
