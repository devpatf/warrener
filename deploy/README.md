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
| `docker-compose.yml` | server + postgres, optional `gateway` profile |
| `.env.example` | every setting, copy to `.env` |
| `server.Dockerfile` | server image: NestJS + dashboard + `wrn` downloads + `install.sh` |
| `wrn.Dockerfile` | agent image (used for the gateway) |
| `systemd/wrn.service` | unit for `wrn daemon` on hosts (installed by `install.sh` and the packages) |
| `packaging/wrn.nfpm.yaml` | `.deb`/`.rpm` for `wrn` |
| `install.sh` | one-line agent installer, served by the server at `/install.sh` |
| `desktop-build.Dockerfile` | toolchain for Warrener Desktop (`desktop/scripts/build-in-docker.sh`) |

## 1. Server

Requirements: Docker with Compose v2, a DNS name (e.g. `warrener.example.org`) and a TLS reverse proxy
(Caddy, Traefik, nginx …) forwarding to `127.0.0.1:3300`.

```bash
git clone https://github.com/devpatf/warrener.git && cd warrener/deploy
cp .env.example .env
# fill in: POSTGRES_PASSWORD, PUBLIC_URL (the https URL), and the two secrets:
sed -i "s|^MASTER_ENCRYPTION_KEY=.*|MASTER_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" .env
docker compose up -d --build        # or pull prebuilt images, see WARRENER_*_IMAGE
docker compose ps                   # server becomes "healthy" (GET /api/v1/health)
```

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
3. Start it on the same host as the server:

   ```bash
   docker compose --profile gateway up -d --build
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
  warrener/wrn:latest --gateway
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

## 5. Connect a person

1. Create the user (Dashboard → *Users*) or let them sign in via OIDC. Allow them in the network
   (*Networks → device groups*).
2. On their Linux computer install the agent (step 4 without `--key`, or the `wrn` package) and
   **Warrener Desktop** (`warrener-desktop_*.deb` / `.rpm`). Their user must be in the `warrener` group
   (the installer adds the user who ran `sudo`; log out and in once).
3. Open Warrener Desktop, enter the server address, click the connect button and sign in in the
   browser. The session ring shows how long the device session lasts; ten minutes before it ends a
   notification asks to sign in again.

CLI alternative: `wrn login --server https://warrener.example.org && wrn up`.

## Building the images locally

The images compile Go, so on the development workstation always hold the Go lock:

```bash
V="--build-arg VERSION=$(git describe --tags --always --dirty) --build-arg COMMIT=$(git rev-parse --short HEAD)"
scripts/with-go-lock sudo docker build -f deploy/server.Dockerfile $V -t warrener/server .
scripts/with-go-lock sudo docker build -f deploy/wrn.Dockerfile $V -t warrener/wrn .
desktop/scripts/build-in-docker.sh      # → desktop/build/packages/*.deb, *.rpm
```

Without `VERSION` the binaries report `dev`. `docker compose build` passes `WARRENER_VERSION` /
`WARRENER_COMMIT` from `.env`.

`wrn` packages: build the binary to `go/bin/wrn` (`cd go && CGO_ENABLED=0 go build -o bin/wrn ./cmd/wrn`),
then `cd deploy/packaging && VERSION=0.1.0 ARCH=amd64 nfpm package -f wrn.nfpm.yaml -p deb -t /tmp`.
