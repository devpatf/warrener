#!/bin/sh
# Warrener agent installer. Served by the Warrener server at /install.sh:
#   curl -fsSL https://warrener.example.org/install.sh | sudo sh
#   curl -fsSL https://warrener.example.org/install.sh | sudo sh -s -- --key wek_…   (enroll a machine)
# Installs /usr/bin/wrn and the systemd unit wrn.service, creates the group "warrener" and starts the daemon.
# WARRENER_URL defaults to the server this script was served from (substituted by the server) or must be set.
set -eu

WARRENER_URL="${WARRENER_URL:-__WARRENER_URL__}"
ENROLL_KEY=""
ADVERTISE=""
TAGS=""

usage() {
  cat <<EOF
Usage: install.sh [--url https://warrener.example.org] [--key wek_…] [--advertise-routes CIDR,…] [--tags a,b]
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --url) WARRENER_URL="$2"; shift 2 ;;
    --key) ENROLL_KEY="$2"; shift 2 ;;
    --advertise-routes) ADVERTISE="$2"; shift 2 ;;
    --tags) TAGS="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

case "$WARRENER_URL" in
  http://*|https://*) WARRENER_URL="${WARRENER_URL%/}" ;;
  *) die "set WARRENER_URL (or pass --url) to your Warrener server, e.g. https://warrener.example.org" ;;
esac

[ "$(uname -s)" = "Linux" ] || die "only Linux is supported"
if [ "$(id -u)" -ne 0 ]; then
  die "run as root (curl -fsSL $WARRENER_URL/install.sh | sudo sh)"
fi

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) die "unsupported architecture $(uname -m) (amd64 and arm64 are available)" ;;
esac

if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto '=https,http' -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "curl or wget is required"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

say "Downloading wrn ($ARCH) from $WARRENER_URL"
fetch "$WARRENER_URL/downloads/wrn-linux-$ARCH" "$TMP/wrn"
if fetch "$WARRENER_URL/downloads/SHA256SUMS" "$TMP/SHA256SUMS" 2>/dev/null && command -v sha256sum >/dev/null 2>&1; then
  want="$(grep " wrn-linux-$ARCH\$" "$TMP/SHA256SUMS" | cut -d' ' -f1)"
  have="$(sha256sum "$TMP/wrn" | cut -d' ' -f1)"
  [ -z "$want" ] || [ "$want" = "$have" ] || die "checksum mismatch for wrn-linux-$ARCH"
fi
install -m 0755 "$TMP/wrn" /usr/bin/wrn

say "Installing systemd unit"
if ! fetch "$WARRENER_URL/downloads/wrn.service" "$TMP/wrn.service" 2>/dev/null; then
  cat >"$TMP/wrn.service" <<'UNIT'
[Unit]
Description=Warrener agent (wrn daemon)
Wants=network-online.target
After=network-online.target

[Service]
EnvironmentFile=-/etc/default/wrn
ExecStart=/usr/bin/wrn daemon $WRN_ARGS
Restart=on-failure
RestartSec=3s
RuntimeDirectory=warrener
StateDirectory=warrener
StateDirectoryMode=0700
Group=warrener
UMask=0007
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
UNIT
fi
install -m 0644 "$TMP/wrn.service" /etc/systemd/system/wrn.service
if [ ! -f /etc/default/wrn ]; then
  mkdir -p /etc/default
  printf '# Options for wrn daemon (see wrn daemon --help)\nWRN_ARGS=\nWARRENER_SERVER=%s\n' "$WARRENER_URL" >/etc/default/wrn
fi

if ! getent group warrener >/dev/null 2>&1; then
  say "Creating group warrener"
  if command -v groupadd >/dev/null 2>&1; then groupadd --system warrener; else addgroup --system warrener; fi
fi
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ] && command -v usermod >/dev/null 2>&1; then
  usermod -aG warrener "$SUDO_USER" && say "Added $SUDO_USER to group warrener (log in again to use it)"
fi

command -v wg >/dev/null 2>&1 || echo "note: wireguard-tools not found (optional, useful for debugging)"
if ! modprobe -n wireguard >/dev/null 2>&1 && [ ! -d /sys/module/wireguard ]; then
  echo "note: no WireGuard kernel module found; wrn falls back to userspace (wireguard-go)"
fi

if [ -d /run/systemd/system ]; then
  systemctl daemon-reload
  systemctl enable --now wrn.service
  # wait for the socket
  i=0; while [ ! -S /run/warrener/wrn.sock ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
else
  echo "note: systemd not found; start the daemon yourself: wrn daemon &"
fi

if [ -n "$ENROLL_KEY" ]; then
  say "Enrolling this machine"
  set -- up --server "$WARRENER_URL" --key "$ENROLL_KEY"
  [ -z "$ADVERTISE" ] || set -- "$@" --advertise-routes "$ADVERTISE"
  [ -z "$TAGS" ] || set -- "$@" --tags "$TAGS"
  /usr/bin/wrn "$@"
  exit 0
fi

cat <<EOF

Warrener agent installed ($(/usr/bin/wrn version 2>/dev/null | head -n1 || echo wrn)).

Next steps
  Server / VM (machine):   sudo wrn up --server $WARRENER_URL --key wek_…
  Your computer (person):  wrn login --server $WARRENER_URL && wrn up
                           or install Warrener Desktop
  Status:                  wrn status   ·   journalctl -u wrn -f
EOF
