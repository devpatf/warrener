#!/bin/sh
# Lab entrypoint: optionally recreate a bare Docker host's firewall inside this container's own
# network namespace (iptables FORWARD policy DROP + an empty DOCKER-USER chain, as dockerd leaves it),
# then run `wrn daemon "$@"`. Nothing here touches the host's netns.
set -e
if [ "${LAB_DOCKER_FORWARD_DROP:-0}" = 1 ]; then
  for t in iptables ip6tables; do
    $t -w -N DOCKER-USER 2>/dev/null || true
    $t -w -C FORWARD -j DOCKER-USER 2>/dev/null || $t -w -I FORWARD -j DOCKER-USER
    $t -w -P FORWARD DROP
  done
  echo "lab: simulated Docker host firewall (FORWARD policy DROP, DOCKER-USER chain)"
fi
if [ "${LAB_EXIT_VPN:-0}" = 1 ]; then
  echo "lab: simulated policy-routing VPN on $(/usr/local/bin/lab-vpn.sh)"
fi
exec /usr/local/bin/wrn daemon "$@"
