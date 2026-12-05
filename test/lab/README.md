# Cross-host lab

A real Warrener deployment spread over two hosts of the homelab, provisioned entirely through the public
API and the `wrn` CLI, plus an acceptance script that checks the data plane end to end (IPv4 and IPv6).

```
                 labhub 192.0.2.103                                    labedge 192.0.2.5
 ┌──────────────────────────────────────────┐              ┌───────────────────────────────────────────────┐
 │ postgres ── server :3300 (TCP, published) │◄── HTTP ─────┤ m1      tag client   network lab   (machine)  │
 │                │ long-poll                │              │ m2      tag server   network lab   (machine)  │
 │                │                          │              │ v4only  tag client   IPv6 disabled by sysctl  │
 │             gateway gw1  UDP 51820 ◄──────┼── WireGuard ─┤ router  tag router   network lab, advertises  │
 │   (wrn daemon --gateway, nftables, DNS)   │   over LAN   │         10.201.2.0/24 + fd00:201:2::/64 ──► lan│
 └──────────────────────────────────────────┘              │ laptop  device (wrn up --device), network office│
                                                            └───────────────────────────────────────────────┘
```

Everything runs in containers with their own network namespace (`cap_add: NET_ADMIN`, no host networking),
compose project `warrener-lab`, files in `/opt/warrener-lab/{labhub,labedge}`. Only TCP 3300 and UDP 51820 are
published on labhub; nothing is published on labedge. The machines reach the gateway through Docker NAT over the
real LAN.

| Container | Image | Role |
|---|---|---|
| labhub `postgres` | `postgres:17-alpine` | database (volume `warrener-lab_pgdata`) |
| labhub `server` | `warrener/server:lab` (`deploy/server.Dockerfile`, real `wrn` downloads baked in) | API + dashboard, `PUBLIC_URL=http://192.0.2.103:3300` |
| labhub `gateway` | `warrener-lab/node` (`deploy/wrn.Dockerfile` + test tools) | `wrn daemon --gateway`, enrolled with a `wgk_` key |
| labedge `m1`, `m2`, `router`, `laptop` | `warrener-lab/node` | `wrn daemon`; machines enrolled with `wrn up --key`, the laptop via device code |
| labedge `v4only` | `warrener-lab/node` | machine with `disable_ipv6=1` (all + default): must run IPv4-only |
| labedge `lan` | `warrener-lab/node` | busybox httpd on the router's LAN (`internal` network, no route to the overlay) |
| labhub `inet` | `warrener-lab/node` | "the internet": busybox httpd at 198.51.100.10 / 2001:db8:100::10 on an `internal` network only the gateway is attached to; reached by peers that route all traffic (policy `client-internet`), replies only work through the gateway's masquerade |

`LAB_DOCKER_FORWARD_DROP=1` (gateway and router) recreates a bare Docker host's firewall inside the
container's own netns — iptables `FORWARD` policy `DROP` plus an empty `DOCKER-USER` chain — so the lab
exercises wrn's iptables compatibility rules (see `go/internal/fwcompat`).

## Run

From the workstation (needs ssh to both hosts as root, local Docker via sudo; never runs `wrn up/daemon`
locally — the local `wrn` is only used as an admin CLI over HTTP):

The addresses in this directory (`192.0.2.103` = labhub, `192.0.2.5` = labedge) are placeholders; pass the real
hosts in the environment, e.g. `export LABHUB=root@<labhub-ip> LABEDGE=root@<labedge-ip>` (the server URL and the
gateway endpoint follow from `LABHUB`; override with `LABHUB_IP` / `SRV`). For the browser e2e set `E2E_URL`.

```bash
test/lab/up.sh          # build images (Go under the lock), ship, fresh DB, provision via API/CLI (~5 min)
test/lab/verify.sh      # acceptance test (~9 min incl. waiting for the 5 min device session to expire)
SKIP_EXPIRY=1 test/lab/verify.sh
test/lab/down.sh        # stop and remove containers, networks and volumes on both hosts
```

`SKIP_BUILD=1 test/lab/up.sh` reuses the images already on the hosts. `verify.sh` is rerunnable: it signs the
laptop in again when its session has ended, and re-enables `m2` after the disable test.

`up.sh` provisions exactly what an operator would:

1. `POST /api/v1/setup` (first admin), an API key from the admin's web session;
2. `wrn network create lab` / `office --device-session-ttl 5m`, `wrn key create --kind gateway`, a reusable
   machine key with tags;
3. the gateway enrolls on first start; `wrn up --key … --tags …` in m1, m2 and router
   (`--advertise-routes 10.201.2.0/24,fd00:201:2::/64`);
4. `wrn route approve`, `wrn policy apply -f test/lab/policies.yaml`;
5. `device-login.sh`: `wrn up --device --network office` in the laptop container prints a user code, which is
   approved like a person would — `POST /api/v1/oauth/device/:code` with the admin's session cookie and
   `X-Warrener-Client: web`.

State for the scripts (admin password, cookie jar, API key, machine key) lives in `test/lab/.state/`
(git-ignored). The browser e2e (`test/e2e/`) uses the same admin.

## What verify.sh asserts

| Area | Checks (v4 and v6 where it applies) |
|---|---|
| Tunnels | all five peers `connected`; ≥ 5 live handshakes on the gateway; ping both gateway addresses |
| IPv6 disabled host | `v4only` connected without IPv6 on `wrn0`, reaches m2 and the LAN over IPv4, DNS works, exactly one "running IPv4-only" warning, no apply errors |
| Policies | `tag:client → tag:server : tcp 8080, icmp` allowed; tcp 9090 **dropped** (curl times out); reverse direction dropped |
| Network → network | `network:office → network:lab : tcp 8080` from the laptop; lab → office blocked |
| Subnet router | m1 → LAN host via masquerade (HTTP + ping); LAN host has no route back; m2 and the laptop blocked |
| DNS | A via both gateway addresses, no automatic AAAA, cross-network name, NXDOMAIN, upstream forwarding |
| Docker firewall compat | FORWARD policy DROP present, wrn's `DOCKER-USER` accept rules on gateway and router, `inet warrener` still drops |
| Dashboard API | `/overview` peers online + gateway online, per-policy hits from nft counters, policy tester |
| Disable | `wrn peer disable m2` → gateway drops the peer, m1 → m2 fails, m2 tears down (`PEER_DISABLED`); `enable` → m2 reconnects by itself |
| Re-enroll | `wrn peer rm m2` → m2 gets `TOKEN_REVOKED`, forgets its identity; `wrn up --key` enrolls afresh (new peer id, reachable again); on a healthy machine `wrn up --key` says "Already enrolled" |
| Device expiry | after the 5 min TTL: laptop `expired`, `wrn0` gone, gateway pruned the peer, server shows `expired` |
| Desktop IPC | if `desktop/build/ipccheck` exists: Warrener Desktop's IPC client against the laptop's real daemon (status, networks, resources, watch, down → `disconnected` → up) |

## What stays on the hosts

Images `warrener/server:lab`, `warrener-lab/node:latest` (labhub, labedge) and the compose files in
`/opt/warrener-lab/` are kept for reruns. `down.sh` removes all containers, networks and volumes. To remove
everything: `docker image rm warrener/server:lab warrener-lab/node:latest && rm -rf /opt/warrener-lab`.
