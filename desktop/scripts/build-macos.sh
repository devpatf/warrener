#!/usr/bin/env bash
# Builds Warrener for macOS: a universal (arm64 + amd64) Warrener.app plus wrn, in one installer package
# (/Applications/Warrener.app, /usr/local/bin/wrn, LaunchDaemon dev.farnkopf.warrener.wrn via postinstall).
# Go cross-compiles without cgo (Wails' purego build), so the binaries build anywhere; lipo, codesign, sips,
# iconutil and pkgbuild need macOS (CI: a macos runner). DRY_RUN=1 stops before the macOS-only steps.
#   VERSION=1.2.3 desktop/scripts/build-macos.sh   → desktop/build/macos/warrener-desktop-macos-universal.pkg
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/desktop"
: "${VERSION:=0.1.0~dev}"
: "${COMMIT:=}"
GO="${GO:-go}"
OUT=build/macos
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

if [ "${SKIP_FRONTEND:-0}" != 1 ] || [ ! -f frontend/dist/index.html ]; then
  echo "==> frontend"
  FE=$WORK/frontend
  mkdir -p "$FE"
  tar -C frontend --exclude=node_modules --exclude=dist --exclude=dist-mock -cf - . | tar -C "$FE" -xf -
  (cd "$FE" && npm ci --no-audit --no-fund --loglevel=error && npm run build)
  rm -rf frontend/dist && cp -r "$FE/dist" frontend/dist
fi

for arch in arm64 amd64; do
  echo "==> Warrener + wrn $VERSION (darwin/$arch)"
  CGO_ENABLED=0 GOOS=darwin GOARCH=$arch "$GO" build -tags production,purego -trimpath -buildvcs=false \
    -ldflags "-s -w -X main.version=$VERSION" -o "$WORK/Warrener-$arch" .
  (cd "$ROOT/go" && CGO_ENABLED=0 GOOS=darwin GOARCH=$arch "$GO" build -trimpath -buildvcs=false \
    -ldflags "-s -w -X github.com/devpatf/warrener/go/internal/version.Version=$VERSION -X github.com/devpatf/warrener/go/internal/version.Commit=$COMMIT" \
    -o "$WORK/wrn-$arch" ./cmd/wrn)
done

# CFBundleShortVersionString must be numeric: 1.2.3-rc.1 / 0.1.0~gitabc → 1.2.3 / 0.1.0
short=$(printf '%s' "$VERSION" | sed -E 's/^v//; s/^([0-9]+(\.[0-9]+){0,2}).*/\1/')
case $short in [0-9]*) ;; *) short=0.0.0 ;; esac

APP=$WORK/root/Applications/Warrener.app
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$WORK/root/usr/local/bin"
sed "s/@VERSION@/$short/g" packaging/macos/Info.plist > "$APP/Contents/Info.plist"

if [ "${DRY_RUN:-0}" = 1 ]; then
  cp "$WORK/Warrener-arm64" "$APP/Contents/MacOS/Warrener"
  cp "$WORK/wrn-arm64" "$WORK/root/usr/local/bin/wrn"
  (cd "$WORK/root" && find . -type f | sort)
  file "$WORK"/Warrener-* "$WORK"/wrn-* 2>/dev/null || true
  echo "DRY_RUN: stopping before lipo, iconutil, codesign and pkgbuild"
  exit 0
fi
[ "$(uname -s)" = Darwin ] || { echo "packaging needs macOS (lipo, iconutil, codesign, pkgbuild); use DRY_RUN=1 elsewhere" >&2; exit 1; }

echo "==> universal binaries"
lipo -create -output "$APP/Contents/MacOS/Warrener" "$WORK/Warrener-arm64" "$WORK/Warrener-amd64"
lipo -create -output "$WORK/root/usr/local/bin/wrn" "$WORK/wrn-arm64" "$WORK/wrn-amd64"
lipo -info "$APP/Contents/MacOS/Warrener" "$WORK/root/usr/local/bin/wrn"

echo "==> icon"
ICONSET=$WORK/warrener.iconset
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s assets/warrener-512.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  d=$((s * 2))
  if [ $d -le 512 ]; then sips -z $d $d assets/warrener-512.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
  else cp assets/warrener-512.png "$ICONSET/icon_${s}x${s}@2x.png"; fi
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/warrener.icns"

echo "==> ad-hoc signature (not notarized: Gatekeeper asks once)"
codesign --force --sign - "$WORK/root/usr/local/bin/wrn"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

echo "==> package"
pkg=$OUT/warrener-desktop-macos-universal.pkg
pkgbuild --analyze --root "$WORK/root" "$WORK/component.plist" >/dev/null
# Install to /Applications even if a copy of Warrener.app was moved elsewhere.
plutil -replace 0.BundleIsRelocatable -bool NO "$WORK/component.plist"
pkgbuild --root "$WORK/root" --component-plist "$WORK/component.plist" --scripts packaging/macos/scripts \
  --identifier dev.farnkopf.warrener --version "$short" --install-location / "$pkg"
pkgutil --payload-files "$pkg" | head -20
ls -la "$pkg"
