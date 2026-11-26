#!/bin/sh
# Packs the built Warrener Desktop (build/bin/warrener-desktop) with its desktop entry, metainfo and icons into a
# tarball for systems without .deb/.rpm. Runs after build-linux.sh (deploy/server.Dockerfile, stage desktop-build):
#   sh desktop/scripts/tarball.sh /out/warrener-desktop-linux-amd64.tar.gz
set -eu
out=${1:?usage: tarball.sh <out.tar.gz>}
DESK=${DESK:-/src/desktop}
name=$(basename "$out" .tar.gz)
tmp=$(mktemp -d)
root="$tmp/$name"
id=dev.farnkopf.Warrener

mkdir -p "$root/bin" "$root/share/applications" "$root/share/metainfo" "$root/share/icons/hicolor/scalable/apps"
install -m 0755 "$DESK/build/bin/warrener-desktop" "$root/bin/warrener-desktop"
install -m 0644 "$DESK/packaging/$id.desktop" "$root/share/applications/$id.desktop"
install -m 0644 "$DESK/packaging/$id.metainfo.xml" "$root/share/metainfo/$id.metainfo.xml"
install -m 0644 "$DESK/assets/warrener.svg" "$root/share/icons/hicolor/scalable/apps/$id.svg"
for s in 32 48 64 128 256 512; do
  mkdir -p "$root/share/icons/hicolor/${s}x${s}/apps"
  install -m 0644 "$DESK/assets/warrener-$s.png" "$root/share/icons/hicolor/${s}x${s}/apps/$id.png"
done
cat >"$root/README.txt" <<'TXT'
Warrener Desktop — Linux build

Requirements: GTK 4 and WebKitGTK 6.0 (Debian/Ubuntu: libgtk-4-1 libwebkitgtk-6.0-4, Fedora: gtk4 webkitgtk6.0)
and the Warrener agent (wrn daemon) on the same computer — the app talks to it over /run/warrener/wrn.sock.
The .deb/.rpm packages of the same release install everything at once.

Install for the current user:
  cp -r bin share ~/.local/        # then start "Warrener" from the app menu, or ~/.local/bin/warrener-desktop
System-wide:
  sudo cp -r bin share /usr/local/
TXT
tar -C "$tmp" -czf "$out" "$name"
rm -rf "$tmp"
echo "tarball: $out"
