# Deploying Warrener

This guide installs a production Warrener: the server (API + dashboard) with PostgreSQL via Docker
Compose, a gateway (the WireGuard hub), then enrolls a server and connects a person's laptop.

```
people / machines ──WireGuard UDP 51820──► gateway (wrn daemon --gateway) ──► routes, nftables, DNS
        │                                         │ HTTPS long-poll
        └──────── HTTPS (login, dashboard) ──────► server :3300 ── PostgreSQL 17
```

## Files

| File | Purpose |
|---|---|
| `docker-compose.yml` | server + postgres, optional `gateway` profile — pulls the images from `ghcr.io/devpatf` |
| `docker-compose.build.yml` | overlay that builds the images from the checkout instead |
| `.env.example` | every setting, copy to `.env` |
| `install-server.sh` | one-line server installer: fetches the compose files of a release, writes `.env` with fresh secrets, creates the first admin and the gateway key, starts the stack |
| `setup.sh` | writes `.env` from `.env.example` with fresh secrets |
| `server.Dockerfile` | server image: NestJS + dashboard + downloads (`wrn` binaries/packages, Warrener Desktop packages, `install.sh`); target `desktop-toolchain` = GTK4/WebKitGTK build image |
| `wrn.Dockerfile` | agent image (used for the gateway) |
| `systemd/wrn.service` | unit for `wrn daemon` on hosts (installed by `install.sh` and the packages) |
| `packaging/wrn.nfpm.yaml` | `.deb`/`.rpm` for `wrn` |
| `install.sh` | one-line agent installer, served by the server at `/install.sh` |
| `build-downloads.sh` | assembles the server's `/downloads` (packages, `SHA256SUMS`, `manifest.json`) in the image build |

## 1. Server

Requirements: Docker with Compose v2, a DNS name (e.g. `warrener.example.org`), a TLS reverse proxy
(Caddy, Traefik, nginx …) forwarding to `127.0.0.1:3300`. The images are public on GitHub Container Registry,
no login needed.

### Installer (one line)

```bash
curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh
# non-interactive:
curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh -s -- \
  --url https://warrener.example.org --email admin@example.org --yes
```

It asks for the public URL, the admin email and password (hidden; empty = generate one) on the terminal, or
takes them as flags. It then downloads `docker-compose.yml` and `.env.example` of the release (latest GitHub
release by default) into `/opt/warrener`, writes `.env` (mode 600) with generated secrets
(`POSTGRES_PASSWORD`, `MASTER_ENCRYPTION_KEY`, `JWT_SECRET`), pulls and starts the stack, checks that the
admin can sign in, creates the gateway's enrollment key and starts the gateway (`COMPOSE_PROFILES=gateway`).
The bootstrap credentials are removed from `.env` once the admin exists. It uses `sudo` when it is not run
as root, never overwrites an existing `.env`, and only offers to install Docker (via get.docker.com) when
asked interactively.

| Flag | |
|---|---|
| `--url URL` | public https URL (`PUBLIC_URL`) |
| `--email EMAIL` | first admin |
| `--admin-password PW` | admin password (≥ 10 characters; better: env `WARRENER_ADMIN_PASSWORD`). Default: asked or generated and printed once |
| `--dir DIR` | installation directory, default `/opt/warrener` |
| `--version X.Y.Z` | release, default the latest (`WARRENER_TAG`) |
| `--gateway` / `--no-gateway` | run the gateway on this host (default yes) |
| `--gateway-endpoint HOST:PORT` | what peers dial, default `<url host>:51820` |
| `--gateway-key wgk_…` | use this key instead of creating one |
| `--upgrade` | existing installation: fetch the release's `docker-compose.yml`, set `WARRENER_TAG`, pull, restart |
| `--no-start` | only write the files |
| `--yes` | no questions (fails if `--url`/`--email` are missing) |

Afterwards set up the TLS reverse proxy (below), open UDP 51820 for the gateway and back up
`MASTER_ENCRYPTION_KEY`. Update later: `… | sh -s -- --upgrade [--version X.Y.Z]`.

### By hand

The host only needs four files from `deploy/`: `docker-compose.yml`, `.env.example`, `setup.sh` (and this README).

```bash
mkdir -p /opt/warrener && cd /opt/warrener          # copy the files here (or clone the repo, cd deploy)
./setup.sh https://warrener.example.org gw.example.org:51820   # → .env with fresh secrets
docker compose up -d                                  # pulls warrener-server:$WARRENER_TAG + postgres
docker compose ps                                     # server becomes "healthy" (GET /api/v1/health)
```

Images (built by CI, see *CI/CD* below): `ghcr.io/devpatf/warrener-server` and
`ghcr.io/devpatf/warrener-wrn` (linux/amd64 + linux/arm64), built for every release with the tags `<x.y.z>`, `<x.y>`
and `latest`. Pick one with `WARRENER_TAG` in `.env` (default `latest`); pin a version for production.
Update: `docker compose pull && docker compose up -d`.

Back up `MASTER_ENCRYPTION_KEY` (it encrypts secrets in the database) and the `pgdata` volume.
Database migrations run automatically on start.

Caddy example:

```
warrener.example.org {
  reverse_proxy 127.0.0.1:3300
}
```

## 2. First admin

Either set `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` in `.env` before the first start, or open
`PUBLIC_URL` — while no user exists the dashboard shows the setup page (the one-time setup link is also
printed in `docker compose logs server`). Enable TOTP for the admin under *Settings*.

## 3. Gateway

The gateway is the hub every tunnel ends at. It needs a public UDP port (default 51820) and the WireGuard
kernel module on the host (`modprobe wireguard`; otherwise it falls back to userspace).

1. Dashboard → **Gateway** → *Create gateway key* (`wgk_…`, shown once).
2. In `.env` set `WARRENER_GATEWAY_KEY=wgk_…` and `WARRENER_GATEWAY_ENDPOINT=gw.example.org:51820`
   (the public address peers dial).
3. Start it on the same host as the server (set `COMPOSE_PROFILES=gateway` in `.env` to make it the default):

   ```bash
   docker compose --profile gateway up -d
   docker compose logs -f gateway      # "enrolled as gateway …", then "applied revision …"
   ```

   The gateway runs in its own network namespace with `NET_ADMIN` and forwarding enabled; it never touches
   the host's interfaces or firewall. Its key and token live in the `gateway-state` volume, so the enrollment
   key is only used once (remove it from `.env` afterwards).

**Gateway on another host:** run the same image there (`--network` must stay the container's own):

```bash
docker run -d --name warrener-gateway --restart unless-stopped \
  --cap-add NET_ADMIN --device /dev/net/tun \
  --sysctl net.ipv4.ip_forward=1 --sysctl net.ipv6.conf.all.forwarding=1 \
  --sysctl net.ipv6.conf.all.disable_ipv6=0 --sysctl net.ipv4.conf.all.src_valid_mark=1 \
  -p 51820:51820/udp -v warrener-gateway:/var/lib/warrener \
  -e WARRENER_SERVER=https://warrener.example.org \
  -e WARRENER_ENROLL_KEY=wgk_… -e WARRENER_ENDPOINT=gw.example.org:51820 \
  ghcr.io/devpatf/warrener-wrn:latest --gateway
```

The dashboard shows the gateway as online once its first status report arrives.

**Gateway or subnet router directly on a host** (`wrn daemon --gateway` via systemd, or a router installed with
`install.sh`): if the host's iptables `FORWARD` chain drops by default — Docker sets `-P FORWARD DROP`, ufw does
the same — that chain would drop tunnel traffic even though Warrener's own nftables table accepts it. `wrn`
detects this and inserts narrowly scoped accept rules tagged `warrener` (gateway: `-i wrn0 -o wrn0`; router:
`-i wrn0 -d <approved route>` plus established replies) into `DOCKER-USER`, or at the top of `FORWARD` without
Docker, for IPv4 and IPv6, and removes them on `wrn down`. Policies are still enforced by `table inet warrener`.
Inside the gateway container (own network namespace) nothing of this is needed.

## 4. Enroll a machine (server / VM / subnet router)

1. Dashboard → **Keys** → *Create enrollment key* for a network (optionally with tags, reusable).
2. On the machine (amd64 or arm64 Linux with systemd):

   ```bash
   curl -fsSL https://warrener.example.org/install.sh | sudo sh -s -- \
     --url https://warrener.example.org --key wek_…
   # subnet router: add --advertise-routes 192.168.1.0/24, then approve the route in the dashboard
   ```

   The script installs `/usr/bin/wrn`, the `wrn.service` unit and the group `warrener`, starts the daemon
   and enrolls. Without `--key` it only installs. Alternatively install the `wrn` `.deb`/`.rpm` and run
   `sudo wrn up --server https://warrener.example.org --key wek_…`.
3. `wrn status` shows the overlay addresses and the gateway handshake.

Nothing is reachable until a **policy** allows it (default deny): Dashboard → *Access*.

### Exit nodes

An exit node is a Linux machine whose own uplink (a second ISP, a host behind a commercial VPN, …) people can use
as their way to the internet, instead of the gateway's. The gateway sends the chosen traffic to it through a GRE
tunnel inside the WireGuard overlay, so people's devices only ever talk to the gateway.

1. On the machine (enrolled as in step 4; the `wrn` version must know exit nodes):

   ```bash
   sudo wrn up --advertise-exit --exit-egress vpn0   # vpn0: the only interface exit traffic may leave through
   ```

   Without `--exit-egress` any interface but the tunnels is used. With it, the exit node **fails closed**: while
   that interface is down, the traffic is rejected and never leaks through the host's other uplink. `wrn status`
   shows the approval and whether the egress is up. `--advertise-exit=false` withdraws the offer.
2. Dashboard → **Exit nodes** → *Approve* (or `wrn exit-node approve <machine>`).
3. Create an **exit profile**: ordered rules *services → exit node or gateway*, first match wins, traffic no rule
   matches leaves through the gateway's uplink; optionally resolve DNS names through the exit node:

   ```bash
   wrn exit-profile set web-via-cobalt --rule tcp:80,tcp:443,udp:443=cobalt --dns-via cobalt \
     --description "Web through cobalt"
   wrn exit-profile set all-via-cobalt --rule any=cobalt --dns-via cobalt
   ```
4. Allow it with a policy whose destination is *internet via the exit node* (*Access* → *Way out*, or in YAML
   `to: [internet:cobalt]`). Every profile whose exit nodes a person may use is offered to them.
5. People choose the profile as their *way out* in Warrener Desktop, on Android or with
   `wrn route-all on --via web-via-cobalt` (`--via gateway` switches back).

Requirements: the `ip_gre` kernel module on the gateway's host and on the exit node (loaded on demand); a host
firewall on the exit node must let GRE (IP protocol 47) in on the WireGuard interface. Policy-routing VPN clients
on the exit node are handled (Warrener keeps its tunnel addresses in the main routing table, rule priority 5).
Exit nodes work with IPv4 and IPv6; traffic is masqueraded at the gateway and again at the exit node.

## 5. Connect a person

1. Create the user (Dashboard → *Users*) or let them sign in via OIDC. Allow them in the network
   (*Networks → device groups*).
2. On their Linux computer install the agent (step 4 without `--key`, or the `wrn` package) and
   **Warrener Desktop**. Both are downloadable from the dashboard (*Connect a device*, `/#/connect`) or directly:
   `<PUBLIC_URL>/downloads/warrener-desktop-amd64.deb` / `.rpm`, `wrn-<amd64|arm64>.deb` / `.rpm`,
   `wrn-linux-<arch>`, `SHA256SUMS` (contracts §7). Their user must be in the `warrener` group
   (the installer adds the user who ran `sudo`; log out and in once).
3. Open Warrener Desktop, enter the server address, click the connect button and sign in in the
   browser. The daemon renews the device session by itself with the stored login, so the device
   stays connected; a new sign-in is only needed after signing out, after 30 days without use, or
   when the session was ended in the dashboard.

CLI alternative: `wrn login --server https://warrener.example.org && wrn up`.

**Windows** (10 or newer, amd64 or arm64): `<PUBLIC_URL>/downloads/warrener-desktop-windows-<arch>-setup.exe`
(also on *Connect a device* and in the GitHub release). One installer for Warrener Desktop, the agent `wrn.exe`
(installed and started as the Windows service *Warrener*, LocalSystem) and Wintun; `wrn` is put on the PATH.
Windows devices sign in like Linux devices (device mode). Gateways and subnet routers stay on Linux. The installer
is not code-signed yet: SmartScreen asks once (*More info → Run anyway*). Silent: `…-setup.exe /S`,
uninstall `"C:\Program Files\Warrener\uninstall.exe" /S` (keeps `%ProgramData%\Warrener`, the device key).
Agent log: `%ProgramData%\Warrener\wrn.log` (administrators only).

**macOS** (12 or newer, Apple silicon and Intel): `<PUBLIC_URL>/downloads/warrener-desktop-macos-universal.pkg`
(also on *Connect a device* and in the GitHub release). Installs `/Applications/Warrener.app` (a menu bar app),
`/usr/local/bin/wrn` and the LaunchDaemon `dev.farnkopf.warrener.wrn`; sign in like on Linux. The package is only
ad-hoc signed, not notarized: open it with right-click → *Open*, or allow it under *System Settings → Privacy &
Security*. Agent log: `/Library/Logs/Warrener/wrn.log`. Uninstall:
`sudo wrn service uninstall && sudo rm -rf /Applications/Warrener.app /usr/local/bin/wrn` (the state in
`/Library/Application Support/Warrener` stays). Gateways and subnet routers stay on Linux.

**Android** (10 or newer): `<PUBLIC_URL>/downloads/warrener-android.apk` (also on *Connect a device*). Enter the
server, sign in, done; the app renews its session itself. Phones without the app keep using the WireGuard QR code.

## 6. One host in several Warrener installations

A host can belong to more than one Warrener installation (e.g. your own and a friend's). Each installation gets
its own agent instance: own interface `wrn-<name>`, state, socket, firewall tables and systemd unit
`wrn@<name>.service`; the first one stays the default instance (`wrn0`, `wrn.service`).

```bash
curl -fsSL https://other.example.org/install.sh | sudo sh -s -- --instance friend --key wek_…
# or by hand, with wrn already installed:
sudo systemctl enable --now wrn@friend
sudo wrn --instance friend up --server https://other.example.org --key wek_…
wrn instances                       # all daemons on this host
wrn --instance friend status        # or: export WARRENER_INSTANCE=friend
```

The two installations must use **different overlay ranges**: both default to `100.64.0.0/16` for their first
network, so create the network in one of them with another range (`ipv4Cidr`, e.g. `100.100.0.0/16`). If they
overlap, the instance that comes second refuses to bring its tunnel up (`wrn status` shows `overlay conflict …`)
instead of hijacking the other one's routes, and comes up by itself once the conflict is gone. What the other
installation may reach on this host is decided by *its* gateway policies; add a local firewall rule on
`wrn-<name>` if the host should expose less. Alternatively the other installation can add the host with a
WireGuard config file (*Host with config file*) — then no second agent runs; uncheck *Gateway as DNS server*
there, or wg-quick replaces the host's resolver.

## Building the images locally

The images compile Go, so on the development workstation always hold the Go lock:

```bash
V="--build-arg VERSION=$(git describe --tags --always --dirty) --build-arg COMMIT=$(git rev-parse --short HEAD)"
scripts/with-go-lock sudo docker build -f deploy/server.Dockerfile $V -t warrener/server .
scripts/with-go-lock sudo docker build -f deploy/wrn.Dockerfile $V -t warrener/wrn .
desktop/scripts/build-in-docker.sh      # → desktop/build/packages/*.deb, *.rpm
desktop/scripts/build-windows-in-docker.sh   # → desktop/build/windows/*-setup.exe (amd64 + arm64)
desktop/scripts/build-macos.sh               # on a Mac → desktop/build/macos/*.pkg (DRY_RUN=1 elsewhere: binaries only)
```

The server image also builds the Windows installers (cross-compiled, NSIS); `--build-arg DESKTOP_WINDOWS=none`
skips them.

Without `VERSION` the binaries report `dev`. To run the stack from a checkout:
`scripts/with-go-lock docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`
(passes `WARRENER_VERSION` / `WARRENER_COMMIT` from `.env`, tags `warrener/server:$WARRENER_TAG`).

`wrn` packages: build the binary to `go/bin/wrn` (`cd go && CGO_ENABLED=0 go build -o bin/wrn ./cmd/wrn`),
then `cd deploy/packaging && VERSION=0.1.0 ARCH=amd64 nfpm package -f wrn.nfpm.yaml -p deb -t /tmp`.

## CI/CD

GitHub Actions (`.github/workflows/`) run **only for release tags** — pushes to `main` and pull requests run
nothing. Images go to GitHub Container Registry (`ghcr.io/devpatf/warrener-*`).

| Workflow | Trigger | What |
|---|---|---|
| `release.yml` → `checks` | tag `v*` | calls `ci.yml`: lint, tests (server e2e against a Postgres service), builds of server, web, Go, desktop, deploy lint (without the macOS check: `desktop-macos` builds the same package). Nothing is published if it fails |
| `release.yml` → `images` | after `checks` | `warrener-server` + `warrener-wrn` for linux/amd64 + linux/arm64: `:<x.y.z>`, `:<x.y>`, `:latest` (pre-releases like `v1.3.0-rc.1` only `:<x.y.z>`) |
| `release.yml` → `desktop` | after `checks` | Warrener Desktop `.deb`, `.rpm` and binary tarball, natively on amd64 and arm64 runners |
| `release.yml` → `desktop-macos` | after `checks` | Warrener for macOS installer (universal), on a macOS runner. Nothing else waits for it (macOS runners are often short) |
| `release.yml` → `android` | after `checks` | Warrener for Android APK, signed with the `ANDROID_*` repository secrets (`android/README.md`); without them no APK |
| `release.yml` → `github-release` | after `images`, `desktop`, `android` | GitHub release: `wrn-linux-<arch>`, `wrn-<arch>.deb/.rpm`, `warrener-desktop-<arch>.deb/.rpm`, `warrener-desktop-linux-<arch>.tar.gz`, `warrener-desktop-windows-<arch>-setup.exe` (from the server image), `warrener-android.apk`, `SHA256SUMS` |
| `release.yml` → `macos-release`, `server-image-macos` | after `desktop-macos` | add `warrener-desktop-macos-universal.pkg` to the release (and `SHA256SUMS`), and rebuild the server image with it in `/downloads` (same tags). If the macOS runner never comes, *Re-run failed jobs* later runs only these |
| `ci.yml` | by hand (*Actions → ci → Run workflow*) | the checks alone, e.g. before tagging |

No secrets are needed: the workflows push with the job's `GITHUB_TOKEN` (`packages: write`). The packages are
public, hosts pull without logging in. Builds use the GitHub Actions cache (BuildKit `type=gha`); Go is
cross-compiled on the build platform, only the Node production dependencies of the arm64 server image run
under QEMU; the desktop app (cgo, GTK4/WebKitGTK) builds natively per architecture. The Windows build needs no
cgo and is cross-compiled inside the server image (stage `desktop-windows`).

### Releases

1. Optionally run the checks first (*Actions → ci → Run workflow*), then tag the commit and push the tag:
   ```bash
   git switch main && git pull
   git tag -a v0.2.0 -m "Warrener 0.2.0"
   git push origin v0.2.0
   ```
   Pre-releases: `v0.3.0-rc.1` (no `:x.y` / `:latest` tags, marked as pre-release on GitHub).
2. `release.yml` runs the checks, builds and pushes the images and the desktop app, then creates the GitHub
   release (generated notes from the commits since the previous tag, plus the image names) with the files attached. The binaries and
   packages report the tag's version (`wrn version`, `GET /api/v1/health`).
3. Roll out: `WARRENER_TAG=0.2.0` in `deploy/.env`, then `docker compose pull && docker compose up -d`.
   Gateways running the `warrener-wrn` image follow the same tag; agents installed from packages update from
   the server's `/downloads` (*Connect a device*) or the release assets.

A failed release can be rerun from the Actions tab (*Re-run jobs*); an existing GitHub release only gets its
assets replaced.

### Staging

Staging (labhub, `/opt/warrener-staging`) is not reachable from GitHub's runners, and the repository is public,
so there is no self-hosted runner (fork pull requests could run code on it). Staging pulls instead:
`WARRENER_TAG=latest` (or a release) in its `.env`, then `docker compose -p warrener-staging pull && docker compose
-p warrener-staging up -d --wait`, by hand or from a timer on the host. To try an unreleased commit there, build
the images locally (*Building the images locally*) and ship them with `docker save | ssh … docker load`.
