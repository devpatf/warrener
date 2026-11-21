#!/bin/sh
# Refresh icon and desktop caches; never fail the install over it.
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications >/dev/null 2>&1 || true
fi
if ! command -v wrn >/dev/null 2>&1; then
  echo "Warrener Desktop needs the Warrener service: install the 'wrn' package (or run the install script from your server)."
fi
exit 0
