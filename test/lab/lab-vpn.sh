#!/bin/sh
# Simulates a policy-routing VPN client inside the exit-node container (as many VPN apps set themselves up):
# the "VPN" is the interface on 203.0.113.0/24; everything except the lab's own uplink (the docker network and
# the gateway host) is routed by rule priority 10 into table 55555, whose blackhole default is the kill switch.
# Idempotent: run again after the interface was down (the kernel drops its routes). Prints the interface.
set -e
dev=$(ip -o -4 addr show | awk '$4 ~ /^203\.0\.113\./ {print $2; exit}')
[ -n "$dev" ] || { echo "lab-vpn: no 203.0.113.x interface" >&2; exit 1; }
ip link set "$dev" up
ip -6 addr add 2001:db8:113::2/64 dev "$dev" nodad 2>/dev/null || true
ip -4 route replace blackhole default table 55555
ip -6 route replace blackhole default table 55555
ip -4 route replace 203.0.113.0/24 dev "$dev" table 55555
ip -6 route replace 2001:db8:113::/64 dev "$dev" table 55555
if ! ip -4 rule show | grep -q 'lookup 55555'; then
  ip -4 rule add priority 9 to 10.200.1.0/24 lookup main
  case "${LAB_HOST:-}" in *.*) ip -4 rule add priority 9 to "$LAB_HOST" lookup main ;; esac
  ip -4 rule add priority 10 lookup 55555
fi
ip -6 rule show | grep -q 'lookup 55555' || ip -6 rule add priority 10 lookup 55555
echo "$dev"
