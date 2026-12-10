# Warrener

**WireGuard network management, done calmly.** Warrener keeps your overlay networks in one place: bring people in
with a browser login, enroll servers with a key, expose whole subnets through a router, and decide precisely who
may reach what — enforced at the gateway, default deny.

> Status: under active development towards v1.

## Concepts

- **Network** — an overlay with its own dual-stack address space (IPv4 from `100.64.0.0/10`, IPv6 ULA).
- **Gateway** — the hub. Terminates all WireGuard tunnels, routes between peers, enforces policies with nftables, answers DNS.
- **Machine** — a server or VM, enrolled once with an enrollment key (`wrn up --key wek_…`).
- **Device** — a person's computer, connected after a browser login (local account or OIDC), with an expiring session.
- **WireGuard config** — for hosts that cannot run `wrn` (NAS, router) and for phones with the WireGuard app: the
  dashboard generates the key pair in the browser and hands out a `.conf` file and a QR code. No agent needed.
- **Route** — a subnet (e.g. a home LAN) that a machine advertises and an admin approves.
- **Policy** — `source → destination : services`. Sources/destinations can be users, groups, peers, tags, segments, networks or routes.
  The destination `internet` lets the sources use the gateway as their way to the internet: people can then switch on
  *Route all traffic through Warrener* in Warrener Desktop, on Android or with `wrn route-all on`.
- **Exit node** — a Linux machine that offers its own uplink (for example a host behind a VPN) as another way out to
  the internet. Admins approve it and define **exit profiles** (e.g. *web through exit node A*: tcp 80/443 and
  udp 443 leave there, the rest through the gateway). A policy `internet via <exit node>` decides who may use it;
  people pick the profile as their *way out* when they route all traffic.

## Quickstart (production)

On a Linux host with Docker Compose v2, a DNS name for the dashboard (behind a TLS reverse proxy forwarding
to `127.0.0.1:3300`) and UDP 51820 open for the gateway, one line installs server, database and gateway
(secrets generated, first admin and gateway key created):

```bash
curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh
# or without questions:
curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh -s -- \
  --url https://warrener.example.org --email admin@example.org --yes
```

Options (`--help`): [deploy/README.md → Installer](deploy/README.md#installer-one-line). By hand, from a checkout:

```bash
git clone https://github.com/devpatf/warrener.git && cd warrener/deploy
cp .env.example .env    # set PUBLIC_URL=https://warrener.example.org, POSTGRES_PASSWORD, WARRENER_GATEWAY_ENDPOINT=gw.example.org:51820
sed -i "s|^MASTER_ENCRYPTION_KEY=.*|MASTER_ENCRYPTION_KEY=$(openssl rand -base64 32)|; s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" .env
sed -i "s|^WARRENER_VERSION=.*|WARRENER_VERSION=$(git describe --tags --always)|" .env
docker compose up -d --build                              # server + PostgreSQL; open PUBLIC_URL → create the first admin
wrn login --server https://warrener.example.org         # wrn from PUBLIC_URL/downloads, or any machine with the CLI
wrn network create home --name Home
sed -i "s|^WARRENER_GATEWAY_KEY=.*|WARRENER_GATEWAY_KEY=$(wrn key create --kind gateway --name gw1 --json | jq -r .token)|" .env
docker compose --profile gateway up -d                   # the hub: WireGuard, nftables, DNS
wrn key create --network home --tags server --reusable --expires 7d   # then on each machine:
#   curl -fsSL https://warrener.example.org/install.sh | sudo sh -s -- --key wek_…
```

Nothing is reachable until a policy allows it (`wrn policy apply -f policies.yaml` or *Access* in the
dashboard). People connect with Warrener Desktop or `wrn up`. Details, TLS proxy and gateway-on-another-host:
[deploy/README.md](deploy/README.md).

## Testing

| | |
|---|---|
| `npm test`, `npm run test:e2e --workspace server` | server unit + API e2e (PostgreSQL) |
| `npm run lint && npm run build` (in `web/`) | dashboard |
| `scripts/go test ./...` (in `go/`) | `wrn`, see [go/TESTING.md](go/TESTING.md) |
| [`test/lab/`](test/lab/README.md) | cross-host lab: real server, gateway and peers in containers on two hosts, `verify.sh` acceptance test |
| [`test/e2e/`](test/e2e/README.md) | Playwright: dashboard flows and the CLI's OAuth browser login against the lab |

## Components

| | |
|---|---|
| `server/` | NestJS API, auth, OAuth authorization server, policy compiler |
| `web/` | React dashboard |
| `go/` | `wrn` — admin CLI, machine/device daemon and gateway |
| `desktop/` | Warrener Desktop for Linux, Windows and macOS (the Windows and macOS installers bundle the `wrn` agent as a service) |
| `android/` | Warrener for Android (Kotlin, Compose, wireguard-android); see `android/README.md` |

Documentation: [design spec](docs/superpowers/specs/2026-11-21-warrener-v1-design.md) · [interface contracts](docs/contracts.md)

## License

Apache-2.0
