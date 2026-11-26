#!/bin/sh
# Reload units after removal; restart after an upgrade so the new binary runs.
# State in /var/lib/warrener and the group are kept (keys and tokens survive a reinstall).
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
  case "$1" in
    upgrade|1) systemctl try-restart wrn.service 'wrn@*.service' >/dev/null 2>&1 || true ;;
  esac
fi
exit 0
