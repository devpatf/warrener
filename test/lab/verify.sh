#!/usr/bin/env bash
# Acceptance test for the cross-host lab (run after up.sh; rerunnable).
#   test/lab/verify.sh                 # everything, incl. waiting for the 5 min device session to expire
#   SKIP_EXPIRY=1 test/lab/verify.sh
set -uo pipefail
. "$(dirname "$0")/lib.sh"

pass=0; fail=0; failed=()
ok()  { pass=$((pass+1)); printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
bad() { fail=$((fail+1)); failed+=("$1"); printf '  \033[31mFAIL\033[0m  %s\n' "$1"; [ -s "$STATE/out" ] && sed 's/^/        /' "$STATE/out" | tail -5; }
section() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
# check <name> <cmd…>: passes when the command succeeds (retried for up to ~30 s).
check() { local n=$1; shift; if retry 15 "$@" >"$STATE/out" 2>&1; then ok "$n"; else bad "$n"; fi; }
# once <name> <cmd…>: like check, without retrying.
once() { local n=$1; shift; if "$@" >"$STATE/out" 2>&1; then ok "$n"; else bad "$n"; fi; }
# dropped <name> <node> <url>: the TCP connection must time out (silently dropped, default deny).
dropped() {
  local n=$1 node=$2 url=$3 rc
  x labedge "$node" curl -sS -m 3 -o /dev/null "$url" >"$STATE/out" 2>&1; rc=$?
  if [ $rc -eq 28 ]; then ok "$n"; else echo "curl exit $rc (want 28 = timed out)" >>"$STATE/out"; bad "$n"; fi
}
# blocked <name> <cmd…>: must fail (any reason: dropped at the gateway or not routed at all).
blocked() { local n=$1; shift; if "$@" >"$STATE/out" 2>&1; then echo "unexpectedly succeeded" >>"$STATE/out"; bad "$n"; else ok "$n"; fi; }
body() { local node=$1 url=$2 want=$3; x labedge "$node" curl -fsS -m 4 "$url" | grep -qx "$want"; }
ping4() { x labedge "$1" ping -4 -c1 -W2 "$2"; }
ping6() { x labedge "$1" ping -6 -c1 -W2 "$2"; }
status_is() { x labedge "$1" wrn status --json | jq -e --arg s "$2" '.state==$s'; }
no_iface() { ! x labedge "$1" ip link show wrn0; }
gw_has_key() { x labhub gateway wg show wrn0 peers | grep -qxF "$1"; }
api() { curl -fsS -H "Authorization: Bearer $(cat "$STATE/api-key")" "$SRV/api/v1$1"; }
peer() { adm peer show "$1" --json | jq -r ".$2"; }

# The whole run is one function, so editing this file while it runs cannot break it.
main() {
[ -s "$STATE/api-key" ] || die "no lab state — run test/lab/up.sh first"
web_login

section "device session (fresh login so the 5 min TTL covers this run)"
if ! status_is laptop connected >/dev/null 2>&1; then
  if "$LAB_DIR/device-login.sh" >"$STATE/out" 2>&1; then ok "laptop: wrn up --device, code approved via web session"; else bad "laptop device login"; fi
else
  ok "laptop already connected"
fi

M1_4=$(peer m1 ipv4); M1_6=$(peer m1 ipv6); M2_4=$(peer m2 ipv4); M2_6=$(peer m2 ipv6)
L_4=$(peer laptop ipv4); L_6=$(peer laptop ipv6)
read -r GW4 GW6 < <(adm network show lab --json | jq -r '.network | "\(.gatewayIpv4) \(.gatewayIpv6)"')
read -r OGW4 OGW6 < <(adm network show office --json | jq -r '.network | "\(.gatewayIpv4) \(.gatewayIpv6)"')
echo "  m1=$M1_4/$M1_6  m2=$M2_4/$M2_6  laptop=$L_4/$L_6  gw(lab)=$GW4/$GW6  gw(office)=$OGW4"
for n in m1 m2 laptop; do
  x labedge "$n" sh -c "ss -ltn | grep -q ':8080 ' || { mkdir -p /tmp/w && echo $n-ok > /tmp/w/index.html && httpd -p 8080 -h /tmp/w && httpd -p 9090 -h /tmp/w; }"
done

section "tunnels (kernel WireGuard over the LAN: labedge containers → labhub:51820)"
for n in m1 m2 router laptop v4only; do check "$n: wrn status connected" status_is "$n" connected; done
check "gateway: ≥5 handshakes within 180 s" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway wg show wrn0 latest-handshakes' \
  | awk -v now=\$(date +%s) '\$2>0 && now-\$2<180 {n++} END {exit !(n>=5)}'"
check "m1 → gateway icmp v4" ping4 m1 "$GW4"
check "m1 → gateway icmp v6" ping6 m1 "$GW6"
check "laptop → office gateway icmp v4" ping4 laptop "$OGW4"
check "laptop → office gateway icmp v6" ping6 laptop "$OGW6"

section "policy client-to-server (tag:client → tag:server : tcp 8080, icmp)"
check   "m1 → m2 tcp/8080 v4 allowed" body m1 "http://$M2_4:8080/" m2-ok
check   "m1 → m2 tcp/8080 v6 allowed" body m1 "http://[$M2_6]:8080/" m2-ok
check   "m1 → m2 icmp v4 allowed" ping4 m1 "$M2_4"
check   "m1 → m2 icmp v6 allowed" ping6 m1 "$M2_6"
dropped "m1 → m2 tcp/9090 v4 dropped (default deny)" m1 "http://$M2_4:9090/"
dropped "m1 → m2 tcp/9090 v6 dropped (default deny)" m1 "http://[$M2_6]:9090/"
dropped "m2 → m1 tcp/8080 v4 dropped (no reverse rule)" m2 "http://$M1_4:8080/"
dropped "m2 → m1 tcp/8080 v6 dropped (no reverse rule)" m2 "http://[$M1_6]:8080/"
blocked "m2 → m1 icmp v4 dropped" ping4 m2 "$M1_4"
blocked "m2 → m1 icmp v6 dropped" ping6 m2 "$M1_6"

section "policy office-to-lab (network:office → network:lab : tcp 8080)"
check   "laptop → m2 tcp/8080 v4 allowed" body laptop "http://$M2_4:8080/" m2-ok
check   "laptop → m2 tcp/8080 v6 allowed" body laptop "http://[$M2_6]:8080/" m2-ok
check   "laptop → m1 tcp/8080 v4 allowed" body laptop "http://$M1_4:8080/" m1-ok
dropped "laptop → m2 tcp/9090 v4 dropped" laptop "http://$M2_4:9090/"
blocked "m1 → laptop tcp/8080 v4 blocked (lab → office not allowed)" x labedge m1 curl -fsS -m 3 "http://$L_4:8080/"
blocked "m1 → laptop tcp/8080 v6 blocked" x labedge m1 curl -fsS -m 3 "http://[$L_6]:8080/"

section "subnet router (approved routes 10.201.2.0/24 + fd00:201:2::/64, masquerade)"
check   "m1 → LAN 10.201.2.10:80 via router" body m1 "http://10.201.2.10/" lan-ok
check   "m1 → LAN [fd00:201:2::10]:80 via router" body m1 "http://[fd00:201:2::10]/" lan-ok
check   "m1 → LAN icmp v4" ping4 m1 10.201.2.10
check   "m1 → LAN icmp v6" ping6 m1 fd00:201:2::10
once    "LAN host has no route to the overlay (so replies only work via masquerade)" \
        bash -c "! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T lan ip route get $M1_4' 2>/dev/null"
blocked "m2 (tag:server) → LAN blocked" x labedge m2 curl -fsS -m 3 http://10.201.2.10/
blocked "laptop → LAN blocked" x labedge laptop curl -fsS -m 3 http://10.201.2.10/
once    "router: nft table inet warrener_router" x labedge router nft list table inet warrener_router

section "route all traffic (policy client-internet: tag:client + network:office → internet : tcp 80, icmp)"
INET4=198.51.100.10; INET6=2001:db8:100::10   # labhub "internet" host behind the gateway (no route to the overlay)
ra() { x labedge "$1" wrn status --json | jq -e "$2"; }
once    "m1: wrn route-all off (clean start)" x labedge m1 wrn route-all off
blocked "m1 → internet host without route-all (not routed)" x labedge m1 curl -fsS -m 3 "http://$INET4/"
check   "m1: internet allowed by policy, not active yet" ra m1 '.routeAllAllowed==true and (.routeAllActive//false)==false'
once    "m1: wrn route-all on" x labedge m1 wrn route-all on
check   "m1: status routeAllActive" ra m1 '.routeAllActive==true'
check   "m1 → internet host tcp/80 v4 (via gateway, masquerade)" body m1 "http://$INET4/" inet-ok
check   "m1 → internet host tcp/80 v6 (via gateway, NAT66)" body m1 "http://[$INET6]/" inet-ok
check   "m1 → internet host icmp v4" ping4 m1 "$INET4"
dropped "m1 → internet host tcp/8080 dropped (policy: tcp 80 only)" m1 "http://$INET4:8080/"
check   "m1 → m2 tcp/8080 still through the overlay" body m1 "http://$M2_4:8080/" m2-ok
check   "m1 → LAN 10.201.2.10 still via the subnet router" body m1 "http://10.201.2.10/" lan-ok
once    "m1: policy routing (suppress_prefixlength 0, not fwmark → own table)" \
        bash -c "r=\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 ip rule'); grep -q 'suppress_prefixlength 0' <<<\"\$r\" && grep -q 'not from all fwmark' <<<\"\$r\""
once    "m1: nft table inet warrener_exit" x labedge m1 nft list table inet warrener_exit
once    "m1: WireGuard peer allows 0.0.0.0/0 and ::/0" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 wg show wrn0 allowed-ips' | grep -q '0.0.0.0/0 ::/0'"
check   "m1: agent keeps talking to the server (state connected, no error)" ra m1 '.state=="connected" and (.error//"")==""'
once    "m1: wrn down removes the full tunnel" x labedge m1 wrn down
check   "m1: no fwmark rule while down" bash -c "! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 ip rule' | grep -q fwmark"
once    "m1: wrn up brings it back" x labedge m1 wrn up --wait 30s
check   "m1 → internet host again after wrn up" body m1 "http://$INET4/" inet-ok
once    "m2: wrn route-all on (tag:server, not allowed)" x labedge m2 wrn route-all on
check   "m2: routeAllAllowed false, not active" ra m2 '.routeAll==true and (.routeAllAllowed//false)==false and (.routeAllActive//false)==false'
blocked "m2 → internet host blocked" x labedge m2 curl -fsS -m 3 "http://$INET4/"
once    "m2: wrn route-all off" x labedge m2 wrn route-all off
once    "v4only: wrn route-all on" x labedge v4only wrn route-all on
check   "v4only → internet host tcp/80 v4 (IPv4-only full tunnel)" body v4only "http://$INET4/" inet-ok
once    "v4only: wrn route-all off" x labedge v4only wrn route-all off
once    "laptop (device): wrn route-all on" x labedge laptop wrn route-all on
check   "laptop → internet host tcp/80 v4" body laptop "http://$INET4/" inet-ok
check   "laptop → m2 tcp/8080 still allowed" body laptop "http://$M2_4:8080/" m2-ok
once    "laptop: wrn route-all off" x labedge laptop wrn route-all off
check   "laptop → internet host no longer routed" bash -c "! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T laptop curl -fsS -m 3 http://$INET4/'"
once    "gateway: masquerade for the internet (nft postrouting)" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway nft list chain inet warrener postrouting' | grep -q masquerade"
once    "gateway: egress accept in DOCKER-USER (v4)" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway iptables -S DOCKER-USER' | grep -q -- '-i wrn0 ! -o wrn0 .*warrener.* -j ACCEPT'"
once    "policy tester: m1 → 198.51.100.10:80 allowed (internet)" bash -c "WARRENER_API_KEY=\$(cat $STATE/api-key) $WRN --server $SRV policy test --from peer:m1 --to cidr:$INET4:80 | grep -q allowed"
once    "m1: wrn route-all off" x labedge m1 wrn route-all off
check   "m1: policy routing removed" bash -c "! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 ip rule' | grep -q fwmark"
blocked "m1 → internet host not routed any more" x labedge m1 curl -fsS -m 3 "http://$INET4/"

section "exit node (exit1 on labhub behind a policy-routing VPN; profile web-via-exit1: tcp 80 → exit1, DNS via exit1)"
XINET4=203.0.113.10; XINET6=2001:db8:113::10   # reachable only through exit1's VPN, not from the gateway
EXIT_DEV=$(x labhub exit sh -c "ip -o -4 addr show | awk '\$4 ~ /^203\\.0\\.113\\./ {print \$2; exit}'")
xs() { x labhub exit wrn status --json | jq -e "$1"; }
gw_sh() { ssh -o BatchMode=yes "$LABHUB" "cd $REMOTE_DIR/labhub && $DC exec -T gateway sh -c $(printf %q "$1")"; }
ex_sh() { ssh -o BatchMode=yes "$LABHUB" "cd $REMOTE_DIR/labhub && $DC exec -T exit sh -c $(printf %q "$1")"; }
check   "exit1: connected, exit node approved, egress $EXIT_DEV up" xs '.state=="connected" and .exitNode.status=="approved" and .exitNode.egressUp==true'
check   "exit1: GRE device wrxe0 towards the gateway" x labhub exit ip -d link show wrxe0
once    "exit1: transfer peer and gateway kept out of the VPN table (rule priority 5)" bash -c "[ \"\$(ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T exit ip rule' | grep -c '^5:')\" -ge 2 ]"
once    "exit1: nft table inet warrener_exitnode (forward only to $EXIT_DEV)" ex_sh "nft list table inet warrener_exitnode | grep -q 'oifname \"$EXIT_DEV\" accept'"
once    "exit1: DOCKER-USER accepts wrxe0 → $EXIT_DEV (FORWARD DROP host)" ex_sh "iptables -S DOCKER-USER | grep -q -- '-i wrxe0 -o $EXIT_DEV'"
exit_listed() { api /exit-nodes | jq -e '.items[]|select(.peerName=="exit1")|.online and .egressUp and .status=="approved"'; }
profile_free() { api /exit-profiles | jq -e '.items[]|select(.name=="web-via-exit1")|.selectedBy==0'; }
check   "exit node list: online, egress up" exit_listed
check   "gateway: GRE device wrx<slot> towards exit1" gw_sh "ip -d link show | grep -q 'gre remote'"
once    "gateway: fwmark rules 5100/5101" gw_sh "ip rule | grep -q '^5100:' && ip rule | grep -q '^5101:'"
check   "m1: profile web-via-exit1 offered" ra m1 '[.exitProfiles[]?.name]|index("web-via-exit1")!=null'
once    "m1: wrn route-all on --via web-via-exit1" x labedge m1 wrn route-all on --via web-via-exit1
check   "m1: route all active with the profile (gateway confirmed the selection)" ra m1 '.routeAllActive==true and .exitProfile!=""'
check   "gateway: steering chain jumps to the profile" gw_sh "nft list chain inet warrener steer | grep -q 'jump x1'"
check   "m1 → $XINET4:80 through exit1" body m1 "http://$XINET4/" exit-ok
check   "m1 → [$XINET6]:80 through exit1 (v6)" body m1 "http://[$XINET6]/" exit-ok
check   "m1 → a network directly attached to the gateway stays local (suppress_prefixlength 0)" body m1 "http://$INET4/" inet-ok
check   "m1 → gateway's internet host icmp still via the gateway's uplink (not in the profile)" ping4 m1 "$INET4"
check   "m1: DNS through exit1 (xinet.exit.test is known only to its resolver)" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW4 xinet.exit.test A')\" = $XINET4 ]"
check   "m2 (not routing all traffic): xinet.exit.test unknown at the gateway" bash -c "[ -z \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 dig +short @$GW4 xinet.exit.test A')\" ]"
check   "m1 → m2 tcp/8080 still through the overlay" body m1 "http://$M2_4:8080/" m2-ok
once    "exit1: VPN interface down" x labhub exit ip link set "$EXIT_DEV" down
check   "exit1: status egressUp false" xs '.exitNode.egressUp==false'
blocked "m1 → $XINET4:80 fails closed (no fallback to the gateway's uplink)" x labedge m1 curl -fsS -m 3 "http://$XINET4/"
once    "exit1: VPN interface up again" x labhub exit lab-vpn.sh
check   "m1 → $XINET4:80 through exit1 again" body m1 "http://$XINET4/" exit-ok
once    "m1: wrn route-all --via gateway" x labedge m1 wrn route-all --via gateway
check   "m1: route all active via the gateway's uplink" ra m1 '.routeAllActive==true and (.exitProfile//"")==""'
check   "m1 → gateway's internet host tcp/80 via the gateway again" body m1 "http://$INET4/" inet-ok
blocked "m1 → $XINET4:80 not reachable via the gateway" x labedge m1 curl -fsS -m 3 "http://$XINET4/"
once    "m1: wrn route-all off" x labedge m1 wrn route-all off
check   "exit profile selection cleared on the server" profile_free

section "DNS (gateway resolver)"
check "A    m2.lab.warrener.internal @$GW4" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW4 m2.lab.warrener.internal A')\" = $M2_4 ]"
check "A    m2.lab.warrener.internal @$GW6 (v6 resolver)" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW6 m2.lab.warrener.internal A')\" = $M2_4 ]"
check "no automatic AAAA for m2.lab.warrener.internal" bash -c "[ -z \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW4 m2.lab.warrener.internal AAAA')\" ]"
check "A    laptop.office.warrener.internal (cross-network) from m1" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW4 laptop.office.warrener.internal A')\" = $L_4 ]"
check "A    m1.lab.warrener.internal from laptop @$OGW4" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T laptop dig +short @$OGW4 m1.lab.warrener.internal A')\" = $M1_4 ]"
check "NXDOMAIN for an unknown name in the zone" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig @$GW4 nope.lab.warrener.internal A' | grep -q NXDOMAIN"
check "unknown names forwarded upstream (example.org)" bash -c "[ -n \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 dig +short @$GW4 example.org A')\" ]"

section "host with IPv6 disabled (disable_ipv6=1): IPv4-only"
once  "v4only: no IPv6 address on wrn0" bash -c "[ -z \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T v4only ip -6 addr show dev wrn0 scope global')\" ]"
check "v4only → m2 tcp/8080 v4 allowed" body v4only "http://$M2_4:8080/" m2-ok
check "v4only → LAN 10.201.2.10 via router" body v4only "http://10.201.2.10/" lan-ok
check "v4only: DNS A m2.lab.warrener.internal" bash -c "[ \"\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T v4only dig +short @$GW4 m2.lab.warrener.internal A')\" = $M2_4 ]"
once  "v4only: one warning 'running IPv4-only', no apply errors" bash -c "l=\$(ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC logs v4only 2>&1'); [ \"\$(grep -c 'running IPv4-only' <<<\"\$l\")\" = 1 ] && ! grep -q 'apply netmap' <<<\"\$l\""

section "Docker-host firewall compat (FORWARD policy DROP simulated in gateway + router netns)"
once "gateway: iptables FORWARD policy is DROP" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway iptables -S FORWARD' | grep -qx -- '-P FORWARD DROP'"
once "gateway: wrn0→wrn0 accept in DOCKER-USER (v4)" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway iptables -S DOCKER-USER' | grep -q -- '-i wrn0 -o wrn0 .*warrener.* -j ACCEPT'"
once "gateway: wrn0→wrn0 accept in DOCKER-USER (v6)" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway ip6tables -S DOCKER-USER' | grep -q -- '-i wrn0 -o wrn0 .*warrener.* -j ACCEPT'"
once "router: accept for 10.201.2.0/24 in DOCKER-USER" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T router iptables -S DOCKER-USER' | grep -q -- '-d 10.201.2.0/24 .*warrener.* -j ACCEPT'"
once "router: accept for fd00:201:2::/64 in DOCKER-USER (v6)" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T router ip6tables -S DOCKER-USER' | grep -q -- '-d fd00:201:2::/64 .*warrener.* -j ACCEPT'"
dropped "m1 → m2 tcp/9090 dropped (fresh drop for the counter; map changes rebuild the table)" m1 "http://$M2_4:9090/"
once "gateway: inet warrener still drops (policy chain counter > 0)" bash -c "ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway nft list chain inet warrener policies' | grep -E 'counter packets [1-9][0-9]* .* drop'"

section "dashboard API"
check "overview: ≥5 peers online" bash -c "curl -fsS -b $STATE/cookies $SRV/api/v1/overview | jq -e '.counts.peersOnline>=5'"
check "overview: topology shows them online" bash -c "curl -fsS -b $STATE/cookies $SRV/api/v1/overview | jq -e '[.topology.peers[]|select(.online)]|length>=5'"
check "overview: gateway online" bash -c "curl -fsS -b $STATE/cookies $SRV/api/v1/overview | jq -e '.gateway.online'"
for p in client-to-server office-to-lab client-to-lan client-internet client-internet-via-exit1; do
  check "policy $p has hits (nft counters → /status → /policies)" bash -c "curl -fsS -b $STATE/cookies '$SRV/api/v1/policies' | jq -e '.items[]|select(.name==\"$p\")|(.hits//0)>0'"
done
once "policy tester: m1 → m2:8080 allowed" bash -c "adm(){ WARRENER_API_KEY=\$(cat $STATE/api-key) $WRN --server $SRV \"\$@\"; }; adm policy test --from peer:m1 --to m2:8080 | grep -q allowed"
once "policy tester: m2 → m1:22 denied" bash -c "adm(){ WARRENER_API_KEY=\$(cat $STATE/api-key) $WRN --server $SRV \"\$@\"; }; adm policy test --from peer:m2 --to m1:22 | grep -q denied"

section "disabling a peer cuts it off"
M2_KEY=$(peer m2 publicKey)
once  "wrn peer disable m2" adm peer disable m2
check "gateway removed m2's WireGuard peer" bash -c "! ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway wg show wrn0 peers' | grep -qxF '$M2_KEY'"
check "m1 → m2 tcp/8080 now fails" bash -c "! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m1 curl -fsS -m 3 http://$M2_4:8080/'"
check "m2 agent: 401 PEER_DISABLED → state error, wrn0 removed" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 wrn status --json' | jq -e '.state==\"error\"' && ! ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 ip link show wrn0'"
once  "wrn peer enable m2" adm peer enable m2
once  "m2 reconnects by itself after enable (agent re-polls within 60 s)" bash -c "for i in \$(seq 1 20); do ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 wrn status --json' | jq -e '.state==\"connected\"' && exit 0; sleep 5; done; exit 1"
check "m1 → m2 tcp/8080 works again" body m1 "http://$M2_4:8080/" m2-ok

IPCCHECK="$REPO/desktop/build/ipccheck"
if [ -x "$IPCCHECK" ]; then
  section "Warrener Desktop IPC client against the laptop's real daemon"
  scp -q "$IPCCHECK" "$LABEDGE:/tmp/ipccheck" && on_labedge "cd $REMOTE_DIR/labedge && $DC cp /tmp/ipccheck laptop:/usr/local/bin/ipccheck >/dev/null 2>&1"
  while read -r line; do
    case "$line" in PASS*) ok "desktop ipc: ${line#PASS  }";; FAIL*) : >"$STATE/out"; bad "desktop ipc: ${line#FAIL  }";; esac
  done < <(x labedge laptop ipccheck -cycle 2>&1 | cut -c1-160)
fi

if [ "${SKIP_EXPIRY:-0}" != 1 ]; then
  section "device session expiry (network office: 5 min TTL)"
  L_KEY=$(peer laptop publicKey)
  EXP=$(x labedge laptop wrn status --json | jq -r .expiresAt)
  wait_s=$(( $(date -d "$EXP" +%s) - $(date +%s) + 20 ))
  echo "  session ends $EXP — waiting ${wait_s}s"
  [ $wait_s -gt 0 ] && sleep $wait_s
  check "laptop: state expired" status_is laptop expired
  check "laptop: wrn0 torn down" no_iface laptop
  check "gateway pruned the laptop's WireGuard peer" bash -c "! ssh -o BatchMode=yes $LABHUB 'cd $REMOTE_DIR/labhub && $DC exec -T gateway wg show wrn0 peers' | grep -qxF '$L_KEY'"
  check "server: device peer status expired" bash -c "curl -fsS -b $STATE/cookies '$SRV/api/v1/peers?kind=device' | jq -e '.items[]|select(.name==\"laptop\")|.status==\"expired\"'"
  blocked "laptop → m2 tcp/8080 no longer reachable" x labedge laptop curl -fsS -m 3 "http://$M2_4:8080/"
fi

section "a machine removed on the server enrolls again with wrn up --key"
OLD_ID=$(peer m2 id)
once  "wrn peer rm m2" adm peer rm m2
check "m2 agent: 401 TOKEN_REVOKED → error, old identity forgotten" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 wrn status --json' | jq -e '.state==\"error\" and (.peer.id // \"\") != \"$OLD_ID\"'"
once  "m2: wrn up --key enrolls afresh (exit 0, connected)" x labedge m2 wrn up --server "$SRV" --key "$(cat "$STATE/machine-key")" --name m2 --tags server --wait 40s
once  "m2 has a new peer id" bash -c "[ \"\$(WARRENER_API_KEY=\$(cat $STATE/api-key) $WRN --server $SRV peer show m2 --json | jq -r .id)\" != $OLD_ID ]"
M2_4=$(peer m2 ipv4)
check "m1 → m2 tcp/8080 works with the new identity" body m1 "http://$M2_4:8080/" m2-ok
once  "wrn up on a healthy machine exits 0 and says so" bash -c "ssh -o BatchMode=yes $LABEDGE 'cd $REMOTE_DIR/labedge && $DC exec -T m2 wrn up --server $SRV --key $(cat "$STATE/machine-key") --wait 10s' 2>&1 | grep -q 'Already enrolled'"

printf '\n\033[1mpassed: %d  failed: %d\033[0m\n' "$pass" "$fail"
for f in "${failed[@]}"; do echo "  failed: $f"; done
[ "$fail" -eq 0 ]
}
main "$@"
