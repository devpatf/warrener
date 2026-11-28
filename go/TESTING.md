# Testing `wrn`

All Go commands go through the machine-wide lock wrapper (`../scripts/go`, from `go/`). Nothing in the unit
tests needs root or touches the host network: the OS layer (netlink/wgctrl, nft, sysctl, resolvectl, DNS bind)
is behind interfaces with fakes (`internal/wg/wgtest`, fake nft/sysctl/DNS runners).

## Unit tests

```bash
cd go
../scripts/go test ./...            # or: make test
../scripts/go test -race ./internal/daemon/ ./pkg/...
make golden                         # rewrite internal/nft/testdata/*.nft after an intended renderer change
make cross                          # static dist/wrn-linux-{amd64,arm64} (CGO_ENABLED=0), built sequentially
```

| Package | What is covered |
|---|---|
| `internal/nft` | gateway ruleset golden (`testdata/gateway.nft`: per-rule interval sets, v4/v6, tcp port lists/ranges, icmp, any, empty family skipped, counter seeding), empty ruleset, router masquerade golden, error cases (bad ports/proto/family/CIDR), comment injection, counter name, `nft -j` counter parsing |
| `internal/fwcompat` | iptables compat rules: Docker host (DOCKER-USER), policy DROP without Docker (FORWARD), ACCEPT/no iptables untouched, router rules follow approved routes, idempotent adoption + removal |
| `internal/wg` | IPv6 disabled (probe or EACCES) → IPv4-only addresses/routes, address/route diff, peer diff planning (add/update-in-place/remove, keepalive, endpoint), local-overlap filter, routes outside interface prefixes, idempotent `Apply` against the fake host |
| `internal/daemon` | IPv4-only peer/gateway (one warning, no v6 DNS listen), cursor reset on PEER_DISABLED, gateway apply (peers, routes, sysctls, nft, DNS, idempotent re-apply, local expiry pruning, policy counters in `/status`), peer apply (local overlap skip / `--accept-local-overlap`, router table, teardown), null gateway, long-poll loop (304 → 500 backoff → 200 → 401 code), backoff, 401 handling per code, IPC over a real unix socket (status, watch, down/up, 0660 socket, 0600 state, non-root enroll → 403), device session handoff against a fake server |
| `pkg/oauthclient` | PKCE S256, loopback login with a fake AS (incl. `hostname` param), forged state rejected, device flow with `authorization_pending` + `slow_down`, refresh rotation, revoke, metadata fallback, JWT claims |
| `internal/api` | contract error body, paging (`ListAll`) incl. unpaged fallback, enroll/status/routes/netmap 304 |
| `internal/config` | credentials 0600 round trip, automatic refresh + persisting the rotated refresh token |
| `internal/dns` | A/AAAA/CNAME chase/NXDOMAIN/NODATA/apex, forwarding with a dead first upstream, UDP+TCP on loopback |
| `internal/resolved`, `internal/router` | resolvectl calls + idempotence, forwarding enable/restore, router table apply/remove |
| `cmd/wrn` | policy YAML → `PUT /policies` body (shorthand + object selectors/services), file errors, `--to host:port` parsing, command tree |

Result (2026-11-21): all packages pass, `-race` clean on daemon/pkg.

## Container e2e on labhub (static maps, `--netmap-file`)

Lab files: `go/e2e/` (`Dockerfile`, `compose.yml`, `gen.sh`, `run-tests.sh`). Everything runs in containers with
their own netns on a private docker network (compose project `warrener-go-dev`, `/opt/warrener-go-dev/` on labhub,
`cap_add: NET_ADMIN`, no host networking). The binary is built locally under the Go lock and copied in.

Topology: underlay `172.31.77.0/24` — `gw` (.2, kernel WireGuard, nftables, DNS), `peer-a` (.3, kernel),
`peer-b` (.4, **userspace wireguard-go** via `/dev/net/tun`, `--userspace`), `router` (.5, also on LAN
`10.77.0.0/24` as .2, masquerade); `lan` (10.77.0.10, httpd, no route back to the overlay). Overlay
`100.64.0.0/16` + `fd3a:12:34:100::/56`. Policies: a→b tcp/8080 + icmp (v4+v6), a→10.77.0.0/24 tcp/80.
An extra "ephemeral" peer in the GatewayMap has `expiresAt` = now + 150 s.

```bash
cd go && make cross && cp dist/wrn-linux-amd64 e2e/wrn
scp e2e/{Dockerfile,compose.yml,gen.sh,run-tests.sh,wrn} root@192.0.2.103:/opt/warrener-go-dev/
ssh root@192.0.2.103
cd /opt/warrener-go-dev
docker build -t warrener-go-dev:latest .
EPH_TTL=150 ./gen.sh            # keys via `wg genkey` in the image, maps into ./conf
docker compose up -d && sleep 5
./run-tests.sh
docker compose down -t 3        # cleanup
```

Docker presets `net.ipv4.ip_forward`/`net.ipv6.conf.all.forwarding`/`disable_ipv6=0` via `sysctls:` because
`/proc/sys` is read-only in containers; the daemon only writes a sysctl when it differs, so this path is exercised
read-only.

Several installations on one host: `gw2` is the hub of a second installation (`100.70.0.0/16`), `multi` runs the
default instance (gw, `100.64.1.20`), instance `second` (gw2) and instance `clash` (a third installation reusing
`100.64.1.20`). Checked: both tunnels side by side with their own routes, `clash` refused without an interface,
teardown of one instance leaves the others alone, `clash` comes up within seconds once the default instance is
down, the default instance is refused while `clash` holds the range and heals after it.

Result (2026-11-26, from scratch): **60 passed, 0 failed** (2026-11-21: 39 before the instance checks)

```
== tunnel
PASS  a: ping gateway v4 / v6, b (userspace): ping gateway, router: ping gateway
PASS  gw: 3 live handshakes · a: wrn status connected · b: interface is wireguard-go
== policies (nftables at the gateway)
PASS  a→b icmp v4 / v6 allowed · a→b tcp/8080 v4 / v6 allowed
PASS  a→b tcp/9090 v4 denied · a→b tcp/8081 v6 denied · b→a icmp denied (no reverse policy)
PASS  counter pol_1111… counts · drop counter in policies chain · foreign table ip nat untouched
== subnet router (masquerade)
PASS  a→LAN 10.77.0.10:80 via router · router: warrener_router table · gw: route 10.77.0.0/24 dev wrn0
PASS  b→LAN denied
== DNS
PASS  A · AAAA via v6 server · CNAME chased · TCP query · NXDOMAIN in zone · forwarded upstream
== live map change (file reload, idempotent apply)
PASS  tcp/8080 denied + 9090 allowed after editing the map · counter survived reload · restored
== IPC down/up
PASS  wrn down · interface removed · status disconnected · wrn up · reachable again
== restart keeps working
PASS  gw restart: a→b tcp/8080 recovers (peers re-handshake within a few seconds)
== local expiry pruning
PASS  ephemeral peer present before expiry · pruned after expiresAt (without a new map)
```

Run 1 had 2 failures, both in the checks rather than in `wrn`: Docker's embedded DNS owns `table ip nat` in every
container netns (the check now asserts that table survives untouched), and right after `docker restart gw` the
peers need a few seconds to re-handshake (the check now retries for up to 30 s).

Ruleset as loaded by the kernel (excerpt, `nft list table inet warrener`):

```
chain policies {
  ip saddr @p1_src4 ip daddr @p1_dst4 tcp dport 8080 counter name "pol_1111…" accept comment "a-to-b-web"
  ip saddr @p1_src4 ip daddr @p1_dst4 meta l4proto icmp counter name "pol_1111…" accept comment "a-to-b-web"
  ip6 saddr @p1_src6 ip6 daddr @p1_dst6 tcp dport 8080 counter name "pol_1111…" accept comment "a-to-b-web"
  ip6 saddr @p1_src6 ip6 daddr @p1_dst6 meta l4proto ipv6-icmp counter name "pol_1111…" accept comment "a-to-b-web"
  ip saddr @p2_src4 ip daddr @p2_dst4 tcp dport 80 counter name "pol_2222…" accept comment "a-to-lan-http"
  counter packets 0 bytes 0 drop
}
```

## Server-integrated e2e on labhub

`go/e2e/compose.server.yml` + `int-tests.sh`: Postgres 17 + the Warrener server (built from a `git archive` of
`origin/main` into a node:24 image on labhub, `Dockerfile.server`) on the same private network. The script logs
in as the bootstrap admin, creates an API key and then drives everything through `wrn`.

```bash
scp e2e/{compose.server.yml,int-tests.sh} root@192.0.2.103:/opt/warrener-go-dev/
ssh root@192.0.2.103 'cd /opt/warrener-go-dev && ./int-tests.sh'
docker compose -p warrener-go-dev -f compose.server.yml --profile gw down -v -t 3   # cleanup
```

Result (2026-11-21, server from `origin/main` @ aea60c1, clean DB): **37 passed, 0 failed**

```
== server            PASS server healthy · admin API key obtained
== admin CLI         PASS network create/ls · key create (wgk_ + wek_) · key ls
== enrollment        PASS gateway enrolled (wgk_) + connected · peer-a/peer-b `wrn up --key` (peer-b userspace)
                     PASS router `wrn up --advertise-routes 10.77.0.0/24` → route pending → `wrn route approve`
                     PASS `wrn policy apply -f` · policy ls · policy test allowed / denied
== data plane        PASS a connected · ping gateway · a→b tcp/8080 v4 + v6 allowed · a→b 9090 denied
                     PASS b→a icmp denied · a→LAN via approved masquerade route · DNS peer-b.home.warrener.internal
                     PASS server sees peers online (POST /status) · policy hits reported (nft counters → policyCounters)
== long-poll         PASS `wrn peer tag` change propagates, a→b still allowed (peer selector)
== device login      PASS device code shown · approved via /api/v1/oauth/device/:code · connected with expiresAt
                     PASS listed as kind=device · `wrn logout` → logged_out, wrn0 gone · server ended the session
== revocation        PASS `wrn peer rm peer-b` → 401 TOKEN_REVOKED → wrn0 torn down → status error
```

Found on the way: `GET /api/v1/routes` rejected `limit`/`offset` (fixed in the server, aea60c1; the CLI also falls
back to an unpaged request). An earlier run was invalid because the database from a previous run survived (my
cleanup `pkill -f` matched its own ssh command); always run `down -v` before a rerun.

Not covered by the e2e: the PKCE loopback browser flow (unit-tested against a fake AS only), systemd-resolved
split DNS (the containers have no resolved; the daemon warns as specified), device session expiry by time
(the local expiry path is unit-tested; the server-side `SESSION_EXPIRED` 401 is unit-tested), `PEER_DISABLED`.

The cross-host lab in `test/lab/` (real server on labhub, peers on labedge, see its README) supersedes this for
end-to-end checks and also covers device session expiry, `PEER_DISABLED`, IPv4-only hosts and the Docker
firewall compat.

Cleanup check after each run: `docker ps -a --filter label=com.docker.compose.project=warrener-go-dev` and
`docker network ls --filter name=warrener-go-dev` are empty. The images `warrener-go-dev:latest` and
`warrener-go-dev-server:latest` stay cached on labhub for reruns.

## Windows

Built without a Windows machine. What runs automatically:

- `go test ./...` on Linux covers the shared logic, including the UAPI codec the Windows host uses
  (`internal/wg/uapi_test.go`, against a real wireguard-go device) and the NRPT rule builder (`internal/nrpt`).
- The Windows test binaries run under Wine (`GOOS=windows go test -c ./internal/daemon` etc., then
  `wine daemon.test.exe`): everything passes except the two IPC tests, which skip themselves because Wine cannot
  create named pipes the way wireguard-go does.
- CI cross-compiles and vets `wrn.exe` and Warrener Desktop for windows/amd64 + arm64.

First run on a real Windows 10/11 PC (a VM is fine; the tunnel needs a reachable gateway):

1. Install `warrener-desktop-windows-amd64-setup.exe` (arm64 on Windows on ARM). Expect: service *Warrener*
   running (`sc query Warrener`), `wrn version` in a new terminal, Start menu entry, `%ProgramData%\Warrener`
   readable only by administrators.
2. Start Warrener Desktop, enter the server, sign in. Expect: adapter `wrn0` (*Warrener Tunnel*) with the overlay
   address (`ipconfig`), routes to the overlay (`route print`), `wrn status` = connected with a handshake.
3. DNS: `Get-DnsClientNrptPolicy` lists `.<zone>` → the gateway; `Resolve-DnsName <peer>.<zone>` answers;
   other names still use the normal resolver.
4. `wrn status` from a non-elevated terminal works; `wrn up --key …` there is refused (needs elevation).
5. Disconnect / connect / switch network in the app and the tray; sleep and resume; reboot (service starts,
   tunnel comes back, app autostarts when enabled in its settings).
6. `wrn service stop`: adapter and NRPT rules are gone. Uninstall: service, files, PATH entry and Start menu
   entry removed; `%ProgramData%\Warrener` stays.
7. Notifications (session ending) appear as Windows toasts.

Logs: `%ProgramData%\Warrener\wrn.log`; the app logs to stderr (`WARRENER_DEBUG=1`).

## macOS

Built without a Mac: Go cross-compiles the agent and Warrener Desktop (Wails' purego build, no cgo); the macOS-only
packaging steps (lipo, iconutil, codesign, pkgbuild) run on GitHub's macOS runner (`ci.yml` → `desktop-macos`).
Covered automatically: resolver-file handling (`internal/macresolver`), the ifconfig/route commands
(`internal/wg/maccmds_test.go`), the LaunchDaemon plist (`cmd/wrn/launchd_test.go`).

First run on a Mac (12+, Apple silicon or Intel):

1. Open `warrener-desktop-macos-universal.pkg` (right-click → Open; it is not notarized). Expect `wrn version` in a
   terminal, `sudo launchctl print system/dev.farnkopf.warrener.wrn` running, Warrener in the menu bar.
2. Sign in and connect: `ifconfig` shows a `utunN` with the overlay address, `netstat -rn` routes to the overlay,
   `cat /etc/resolver/<zone>` names the gateway, `dscacheutil -q host -a name <peer>.<zone>` resolves.
3. Disconnect: the resolver files are gone. `sudo wrn service stop`: utun gone. Sleep/wake and reboot: the tunnel
   comes back.
4. In-app update: with a newer server, the banner opens the package in Installer; afterwards Warrener restarts.

Log: `/Library/Logs/Warrener/wrn.log`.
