#!/bin/sh
# Container e2e checks for wrn (run on the test host from /opt/warrener-go-dev).
set -u
cd "$(dirname "$0")" || exit 1
DC="docker compose -p warrener-go-dev"
V6=fd3a:12:34:100
pass=0; fail=0
ok()   { pass=$((pass+1)); echo "PASS  $1"; }
bad()  { fail=$((fail+1)); echo "FAIL  $1"; }
check(){ name=$1; shift; if "$@" >/tmp/wrn-e2e.out 2>&1; then ok "$name"; else bad "$name"; sed 's/^/      /' /tmp/wrn-e2e.out | tail -5; fi; }
deny() { name=$1; shift; if "$@" >/tmp/wrn-e2e.out 2>&1; then bad "$name (unexpectedly reachable)"; else ok "$name"; fi; }
x()    { svc=$1; shift; $DC exec -T "$svc" "$@"; }

# web servers on peer-b: 8080 allowed, 9090 denied
x peer-b sh -c 'mkdir -p /tmp/w && echo b-ok > /tmp/w/index.html && (httpd -p 8080 -h /tmp/w; httpd -p 9090 -h /tmp/w; httpd -p "[::]:8081" -h /tmp/w) ' >/dev/null 2>&1 || true
sleep 1

echo "== tunnel"
check "a: ping gateway v4"            x peer-a ping -c2 -W2 100.64.0.1
check "a: ping gateway v6"            x peer-a ping -c2 -W2 $V6::1
check "b (userspace): ping gateway"   x peer-b ping -c2 -W2 100.64.0.1
check "router: ping gateway"          x router ping -c2 -W2 100.64.0.1
check "gw: 4 live handshakes"         sh -c "$DC exec -T gw wg show wrn0 latest-handshakes | awk '\$2>0' | wc -l | grep -qx 4"
check "a: wrn status connected"       sh -c "$DC exec -T peer-a wrn status | grep -q connected"
check "b: interface is wireguard-go"  sh -c "$DC logs peer-b 2>&1 | grep -q 'userspace=true'"

echo "== policies (nftables at the gateway)"
check "a→b icmp v4 allowed"           x peer-a ping -c2 -W2 100.64.1.8
check "a→b icmp v6 allowed"           x peer-a ping -c2 -W2 $V6::8
check "a→b tcp/8080 v4 allowed"       x peer-a wget -qO- -T3 http://100.64.1.8:8080/
check "a→b tcp/8080 v6 allowed"       x peer-a wget -qO- -T3 "http://[$V6::8]:8080/"
deny  "a→b tcp/9090 v4 denied"        x peer-a wget -qO- -T3 http://100.64.1.8:9090/
deny  "a→b tcp/8081 v6 denied"        x peer-a wget -qO- -T3 "http://[$V6::8]:8081/"
deny  "b→a icmp denied (no reverse policy)" x peer-b ping -c2 -W2 100.64.1.7
check "counter pol_1111… counts"      sh -c "$DC exec -T gw nft list counter inet warrener pol_11111111111141118111111111111111 | grep -Eq 'packets [1-9]'"
check "drop counter in policies chain" sh -c "$DC exec -T gw nft list chain inet warrener policies | grep -Eq 'counter packets [1-9][0-9]* bytes [0-9]+ drop'"
# Docker's embedded DNS owns "table ip nat" in every container netns: it must survive untouched.
check "foreign table ip nat untouched" sh -c "[ \"\$($DC exec -T gw nft list tables | sort | tr '\n' ' ')\" = 'table inet warrener table ip nat ' ]"

echo "== subnet router (masquerade)"
check "a→LAN 10.77.0.10:80 via router" sh -c "$DC exec -T peer-a wget -qO- -T3 http://10.77.0.10/ | grep -q lan-ok"
check "router: warrener_router table" sh -c "$DC exec -T router nft list table inet warrener_router | grep -q masquerade"
check "gw: route 10.77.0.0/24 dev wrn0" sh -c "$DC exec -T gw ip route show 10.77.0.0/24 | grep -q wrn0"
deny  "b→LAN denied (no policy, no route)" x peer-b wget -qO- -T3 http://10.77.0.10/

echo "== DNS"
check "A record"                      sh -c "$DC exec -T peer-a dig +short @100.64.0.1 peer-b.home.warrener.internal A | grep -qx 100.64.1.8"
check "AAAA record via v6 server"     sh -c "$DC exec -T peer-a dig +short @$V6::1 peer-b.home.warrener.internal AAAA | grep -qx $V6::8"
check "CNAME chased"                  sh -c "$DC exec -T peer-a dig +short @100.64.0.1 web.home.warrener.internal A | grep -qx 100.64.1.8"
check "TCP query"                     sh -c "$DC exec -T peer-a dig +tcp +short @100.64.0.1 peer-a.home.warrener.internal A | grep -qx 100.64.1.7"
check "NXDOMAIN in zone"              sh -c "$DC exec -T peer-a dig @100.64.0.1 nope.home.warrener.internal A | grep -q NXDOMAIN"
check "forwarded upstream"            sh -c "$DC exec -T peer-a dig +short @100.64.0.1 example.org A | grep -Eq '^[0-9.]+$'"

echo "== live map change (file reload, idempotent apply)"
cp conf/gw.json conf/gw.json.orig
sed -i 's/"ports": "8080"/"ports": "9090"/' conf/gw.json
sleep 4
deny  "after change: a→b tcp/8080 denied" x peer-a wget -qO- -T3 http://100.64.1.8:8080/
check "after change: a→b tcp/9090 allowed" x peer-a wget -qO- -T3 http://100.64.1.8:9090/
check "counter survived reload"       sh -c "$DC exec -T gw nft list counter inet warrener pol_11111111111141118111111111111111 | grep -Eq 'packets [1-9]'"
cp conf/gw.json.orig conf/gw.json
sleep 4
check "restored: a→b tcp/8080 allowed" x peer-a wget -qO- -T3 http://100.64.1.8:8080/

echo "== IPC down/up"
check "a: wrn down"                   x peer-a wrn down
check "a: interface removed"          sh -c "! $DC exec -T peer-a ip link show wrn0"
check "a: wrn status disconnected"    sh -c "$DC exec -T peer-a wrn status --json | grep -q '\"disconnected\"'"
check "a: wrn up"                     x peer-a wrn up --wait 15s
check "a: reachable again"            x peer-a ping -c2 -W2 100.64.1.8

echo "== restart keeps working"
$DC restart gw >/dev/null 2>&1
# Peers re-handshake on their own (WireGuard rekey after ~5-15 s of silence).
retry() { i=0; while [ $i -lt 10 ]; do "$@" && return 0; i=$((i+1)); sleep 3; done; return 1; }
check "gw restart: a→b tcp/8080 recovers" retry x peer-a wget -qO- -T3 http://100.64.1.8:8080/

echo "== several installations on one host (instances)"
# wait <seconds> <cmd…> inside the multi container: retry until the command succeeds
mwait() { s=$1; shift; $DC exec -T multi sh -c "i=0; until $*; do i=\$((i+1)); [ \$i -ge $s ] && exit 1; sleep 1; done" >/dev/null 2>&1; }
check "multi: default instance on wrn0"            x multi ip -4 addr show wrn0
check "multi: instance second on wrn-second"       x multi ip -4 addr show wrn-second
# gw was just restarted ("restart keeps working"): the default tunnel re-handshakes within ~15 s
check "multi: default reaches its gateway"         mwait 30 "ping -c1 -W1 100.64.0.1"
check "multi: second reaches the other gateway"    x multi ping -c2 -W2 100.70.0.1
check "multi: each route on its own interface"     sh -c "$DC exec -T multi ip route get 100.70.0.1 | grep -q 'dev wrn-second' && $DC exec -T multi ip route get 100.64.0.1 | grep -q 'dev wrn0 '"
check "multi: status names instance + interface"   sh -c "$DC exec -T multi wrn --instance second status --json | jq -e '.instance==\"second\" and .interface==\"wrn-second\"'"
check "multi: clash refused (overlay conflict)"    sh -c "$DC exec -T multi wrn --instance clash status --json | jq -e '.state==\"error\" and (.error|test(\"overlay conflict\"))'"
check "multi: clash created no interface"          sh -c "! $DC exec -T multi ip link show wrn-clash"
check "multi: wrn instances lists all three"       sh -c "$DC exec -T multi wrn instances --json | jq -e 'map(.instance)|sort == [\"clash\",\"default\",\"second\"]'"
check "multi: second down"                         x multi wrn --instance second down
check "multi: wrn-second gone"                     sh -c "! $DC exec -T multi ip link show wrn-second"
check "multi: default unaffected by that teardown" x multi ping -c2 -W2 100.64.0.1
check "multi: second up again"                     x multi wrn --instance second up
check "multi: second reaches its gateway again"    mwait 30 "ping -c1 -W1 100.70.0.1"
check "multi: default down"                        x multi wrn down
check "multi: clash comes up once the conflict is gone" mwait 40 "ip -4 addr show wrn-clash | grep -q 100.64.1.20"
check "multi: default up again (no wait: it is refused)" x multi wrn up --wait 0
check "multi: default refused while clash holds the range" sh -c "sleep 2; $DC exec -T multi wrn status --json | jq -e '.state==\"error\" and (.error|test(\"wrn-clash\"))'"
check "multi: clash down"                          x multi wrn --instance clash down
check "multi: default heals and reaches its gateway" mwait 40 "ping -c1 -W1 100.64.0.1"
check "multi: second untouched throughout"         x multi ping -c2 -W2 100.70.0.1

echo "== local expiry pruning"
if [ "${SKIP_EXPIRY:-}" = "" ]; then
  E=$(docker run --rm -i --entrypoint wg warrener-go-dev:latest pubkey < conf/eph.key)
  exp=$(grep -o '"expiresAt": "[^"]*"' conf/gw.json | head -1 | cut -d'"' -f4)
  now=$(date -u +%s); until=$(date -u -d "$exp" +%s)
  if [ "$until" -gt "$now" ]; then
    check "ephemeral peer present before expiry" sh -c "$DC exec -T gw wg show wrn0 peers | grep -q '$E'"
    sleep $((until - now + 7))
  fi
  check "ephemeral peer pruned after expiresAt" sh -c "! $DC exec -T gw wg show wrn0 peers | grep -q '$E'"
fi

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
