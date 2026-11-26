#!/bin/sh
# Generates keys and static netmaps into ./conf (runs `wg genkey` in the test
# image; key generation does not touch any network).
set -eu
cd "$(dirname "$0")"
mkdir -p conf
key() { [ -f "conf/$1.key" ] || docker run --rm --entrypoint wg warrener-go-dev:latest genkey > "conf/$1.key"; }
pub() { docker run --rm -i --entrypoint wg warrener-go-dev:latest pubkey < "conf/$1.key"; }
for n in gw peer-a peer-b router eph gw2 multi-a multi-b multi-c; do key $n; done
GW=$(pub gw); A=$(pub peer-a); B=$(pub peer-b); R=$(pub router); E=$(pub eph)
GW2=$(pub gw2); MA=$(pub multi-a); MB=$(pub multi-b)
EXP=$(date -u -d "@$(( $(date +%s) + ${EPH_TTL:-60} ))" +%Y-%m-%dT%H:%M:%SZ)
V6=fd3a:12:34:100

cat > conf/gw.json <<J
{ "gateway": { "id": "gw-1", "name": "gw1" },
  "interface": { "name": "wrn0", "listenPort": 51820, "mtu": 1420,
                 "addresses": ["100.64.0.1/16", "$V6::1/56"] },
  "peers": [
    { "id": "a", "name": "peer-a", "publicKey": "$A", "allowedIPs": ["100.64.1.7/32", "$V6::7/128"], "expiresAt": null },
    { "id": "b", "name": "peer-b", "publicKey": "$B", "allowedIPs": ["100.64.1.8/32", "$V6::8/128"], "expiresAt": null },
    { "id": "r", "name": "router", "publicKey": "$R", "allowedIPs": ["100.64.1.9/32", "$V6::9/128", "10.77.0.0/24"], "expiresAt": null },
    { "id": "e", "name": "ephemeral", "publicKey": "$E", "allowedIPs": ["100.64.1.99/32"], "expiresAt": "$EXP" },
    { "id": "ma", "name": "multi", "publicKey": "$MA", "allowedIPs": ["100.64.1.20/32"], "expiresAt": null }
  ],
  "firewall": { "rules": [
    { "policyId": "11111111-1111-4111-8111-111111111111", "name": "a-to-b-web",
      "src4": ["100.64.1.7/32"], "src6": ["$V6::7/128"], "dst4": ["100.64.1.8/32"], "dst6": ["$V6::8/128"],
      "services": [ { "protocol": "tcp", "ports": "8080" }, { "protocol": "icmp" } ] },
    { "policyId": "22222222-2222-4222-8222-222222222222", "name": "a-to-lan-http",
      "src4": ["100.64.1.7/32"], "src6": [], "dst4": ["10.77.0.0/24"], "dst6": [],
      "services": [ { "protocol": "tcp", "ports": "80" } ] }
  ] },
  "dns": { "listen": ["100.64.0.1", "$V6::1"],
           "zones": [ { "zone": "home.warrener.internal", "records": [
              { "name": "peer-a", "type": "A", "value": "100.64.1.7" },
              { "name": "peer-a", "type": "AAAA", "value": "$V6::7" },
              { "name": "peer-b", "type": "A", "value": "100.64.1.8" },
              { "name": "peer-b", "type": "AAAA", "value": "$V6::8" },
              { "name": "web", "type": "CNAME", "value": "peer-b.home.warrener.internal" } ] } ],
           "upstream": [] } }
J

peermap() { # name id addr4 addr6 allowed... ; extra json for routes in $ROUTES
cat <<J
{ "peer": { "id": "$2", "name": "$1", "kind": "machine", "networkId": "net-home", "dnsName": "$1.home.warrener.internal" },
  "interface": { "name": "wrn0", "addresses": ["$3/32", "$4/128"], "mtu": 1380 },
  "gateway": { "publicKey": "$GW", "endpoint": "172.31.77.2:51820", "keepaliveSeconds": 25,
               "allowedIPs": [$5] },
  "dns": { "servers": ["100.64.0.1", "$V6::1"], "searchDomains": ["home.warrener.internal"] },
  "routes": { "advertise": [${ROUTES:-}] },
  "expiresAt": null }
J
}
GWIPS="\"100.64.0.1/32\", \"$V6::1/128\""
peermap peer-a a 100.64.1.7 $V6::7 "$GWIPS, \"100.64.1.8/32\", \"$V6::8/128\", \"10.77.0.0/24\"" > conf/peer-a.json
peermap peer-b b 100.64.1.8 $V6::8 "$GWIPS, \"100.64.1.7/32\", \"$V6::7/128\"" > conf/peer-b.json
ROUTES='{ "cidr": "10.77.0.0/24", "mode": "masquerade", "status": "approved" }' \
peermap router r 100.64.1.9 $V6::9 "$GWIPS, \"100.64.1.7/32\", \"$V6::7/128\"" > conf/router.json
# ── several installations on one host (container "multi") ──────────────────────
# gw2 is the hub of a second, independent installation (100.70.0.0/16).
cat > conf/gw2.json <<J
{ "gateway": { "id": "gw-2", "name": "gw2" },
  "interface": { "name": "wrn0", "listenPort": 51820, "mtu": 1420, "addresses": ["100.70.0.1/16"] },
  "peers": [ { "id": "mb", "name": "multi", "publicKey": "$MB", "allowedIPs": ["100.70.1.5/32"], "expiresAt": null } ],
  "firewall": { "rules": [] },
  "dns": { "listen": ["100.70.0.1"], "zones": [], "upstream": [] } }
J
v4map() { # name id addr4 gwkey endpoint allowed — every server says interface "wrn0"; the agent picks its own
cat <<J
{ "peer": { "id": "$2", "name": "$1", "kind": "machine", "networkId": "net-$2", "dnsName": "$1.example.internal" },
  "interface": { "name": "wrn0", "addresses": ["$3/32"], "mtu": 1380 },
  "gateway": { "publicKey": "$4", "endpoint": "$5", "keepaliveSeconds": 25, "allowedIPs": [$6] },
  "dns": null, "routes": { "advertise": [] }, "expiresAt": null }
J
}
v4map multi ma 100.64.1.20 "$GW" 172.31.77.2:51820 '"100.64.0.1/32"' > conf/multi-a.json   # default instance
v4map multi mb 100.70.1.5 "$GW2" 172.31.77.6:51820 '"100.70.0.1/32"' > conf/multi-b.json   # instance "second"
# instance "clash": a third installation that reuses the default instance's address → must stay down
v4map multi-clash mc 100.64.1.20 "$GW" 172.31.77.2:51820 '"100.64.0.1/32"' > conf/multi-c.json
chmod 0644 conf/*.json conf/*.key
echo "generated conf/ (ephemeral peer expires $EXP)"
