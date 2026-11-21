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
- **Route** — a subnet (e.g. a home LAN) that a machine advertises and an admin approves.
- **Policy** — `source → destination : services`. Sources/destinations can be users, groups, peers, tags, segments, networks or routes.

## Components

| | |
|---|---|
| `server/` | NestJS API, auth, OAuth authorization server, policy compiler |
| `web/` | React dashboard |
| `go/` | `wrn` — admin CLI, machine/device daemon and gateway |
| `desktop/` | Warrener Desktop for Linux |

Documentation: [design spec](docs/superpowers/specs/2026-11-21-warrener-v1-design.md) · [interface contracts](docs/contracts.md)

## License

Apache-2.0
