#!/bin/sh
# Stop the daemons only on real removal (deb: "remove", rpm: 0 packages left), not on upgrade:
# wrn.service and every instance wrn@<name>.service (enabled or running).
case "$1" in
  remove|0)
    if [ -d /run/systemd/system ]; then
      systemctl disable --now wrn.service >/dev/null 2>&1 || true
      for u in $( (ls /etc/systemd/system/*.wants/ 2>/dev/null; systemctl list-units --all --plain --no-legend 'wrn@*.service' 2>/dev/null | cut -d' ' -f1) \
                  | grep -E '^wrn@[a-z0-9-]+\.service$' | sort -u); do
        systemctl disable --now "$u" >/dev/null 2>&1 || true
      done
    fi
    ;;
esac
exit 0
