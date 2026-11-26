#!/bin/sh
# wrn package postinstall: group for socket access, enable + (re)start the daemon.
set -e

if ! getent group warrener >/dev/null 2>&1; then
  if command -v groupadd >/dev/null 2>&1; then
    groupadd --system warrener
  else
    addgroup --system warrener
  fi
fi

# The desktop user who installed the package (sudo) gets socket access right away.
if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
  if command -v usermod >/dev/null 2>&1; then
    usermod -aG warrener "$SUDO_USER" || true
  fi
fi

if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable wrn.service >/dev/null 2>&1 || true
  systemctl restart wrn.service >/dev/null 2>&1 || true
  # Instances (wrn@<name>) that run already pick up the new binary.
  systemctl try-restart 'wrn@*.service' >/dev/null 2>&1 || true
fi

cat <<'MSG'
Warrener agent installed and started (systemctl status wrn).
  Person's computer:  wrn login --server https://<your-server> && wrn up   (or use Warrener Desktop)
  Server/VM:          sudo wrn up --server https://<your-server> --key wek_…
  Socket access for other users:  sudo usermod -aG warrener <user>  (then log in again)
  A second Warrener installation on this host:
                      sudo systemctl enable --now wrn@work && sudo wrn --instance work up --server … --key wek_…
MSG
exit 0
