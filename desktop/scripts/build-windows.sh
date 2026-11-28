#!/usr/bin/env bash
# Builds the Windows installers (Warrener Desktop + wrn agent + wintun.dll, NSIS) by cross-compiling
# (no cgo on Windows). Runs INSIDE the toolchain (deploy/server.Dockerfile, target desktop-windows-toolchain:
# Go, Node, NSIS, unzip) with the repo at $ROOT (default /src):
#   VERSION=1.2.3 ARCHS="amd64 arm64" desktop/scripts/build-windows.sh
#   → desktop/build/windows/warrener-desktop-windows-<arch>-setup.exe
set -euo pipefail
ROOT=${ROOT:-/src}
cd "$ROOT/desktop"
: "${VERSION:=0.1.0~dev}"
: "${ARCHS:=amd64 arm64}"

# Wintun (signed driver DLL by WireGuard LLC, redistributable unmodified): pinned release.
WINTUN_VERSION=0.14.1
WINTUN_SHA256=07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51

OUT=build/windows
WORK=$(mktemp -d)
cleanup() { rm -rf "$WORK"; rm -f rsrc_windows_*.syso "$ROOT"/go/cmd/wrn/rsrc_windows_*.syso; }
trap cleanup EXIT
mkdir -p "$OUT"

if [ "${SKIP_FRONTEND:-0}" != 1 ] || [ ! -f frontend/dist/index.html ]; then
  echo "==> frontend"
  # Build in a scratch copy so the host's node_modules stay untouched.
  FE=$WORK/frontend
  mkdir -p "$FE"
  tar -C frontend --exclude=node_modules --exclude=dist --exclude=dist-mock -cf - . | tar -C "$FE" -xf -
  (cd "$FE" && npm ci --no-audit --no-fund --loglevel=error && npm run build)
  rm -rf frontend/dist && cp -r "$FE/dist" frontend/dist
fi

echo "==> wintun $WINTUN_VERSION"
zip=${WINTUN_ZIP:-$WORK/wintun.zip}
[ -f "$zip" ] || curl -fsSL "https://www.wintun.net/builds/wintun-$WINTUN_VERSION.zip" -o "$zip"
echo "$WINTUN_SHA256  $zip" | sha256sum -c -
unzip -q "$zip" -d "$WORK"

# 1.2.3-rc.1 / 0.1.0~git1a2b3c → 1.2.3.0 (Windows version resources are numeric).
v4=$(printf '%s' "$VERSION" | sed -E 's/^v//; s/^([0-9]+(\.[0-9]+){0,3}).*/\1/')
case $v4 in [0-9]*) ;; *) v4=0 ;; esac
while [ "$(printf '%s' "$v4" | tr -cd . | wc -c)" -lt 3 ]; do v4="$v4.0"; done

echo "==> resources (icon, manifest, version $VERSION)"
icons=assets/warrener-256.png,assets/warrener-128.png,assets/warrener-64.png,assets/warrener-48.png,assets/warrener-32.png
archlist=$(echo "$ARCHS" | tr ' ' ',')
go run ./tools/winres -name Warrener -desc "Warrener Desktop" -file Warrener.exe -version "$VERSION" \
  -icon "$icons" -arch "$archlist" -out . -ico "$WORK/warrener.ico" >/dev/null
go run ./tools/winres -name Warrener -desc "Warrener agent and CLI (wrn)" -file wrn.exe -version "$VERSION" \
  -icon "$icons" -arch "$archlist" -out "$ROOT/go/cmd/wrn" >/dev/null

for arch in $ARCHS; do
  echo "==> Warrener Desktop + wrn $VERSION (windows/$arch)"
  stage=$WORK/stage-$arch
  mkdir -p "$stage"
  CGO_ENABLED=0 GOOS=windows GOARCH=$arch go build -tags production -trimpath -buildvcs=false \
    -ldflags "-s -w -H windowsgui -X main.version=$VERSION" -o "$stage/Warrener.exe" .
  (cd "$ROOT/go" && CGO_ENABLED=0 GOOS=windows GOARCH=$arch go build -trimpath -buildvcs=false \
    -ldflags "-s -w -X github.com/devpatf/warrener/go/internal/version.Version=$VERSION -X github.com/devpatf/warrener/go/internal/version.Commit=${COMMIT:-}" \
    -o "$stage/wrn.exe" ./cmd/wrn)
  cp "$WORK/wintun/bin/$arch/wintun.dll" "$stage/"
  sed 's/$/\r/' "$WORK/wintun/LICENSE.txt" > "$stage/wintun-LICENSE.txt"
  sed 's/$/\r/' "$ROOT/LICENSE" > "$stage/LICENSE.txt"
  cp "$WORK/warrener.ico" "$stage/"
  file "$stage/Warrener.exe" "$stage/wrn.exe" "$stage/wintun.dll" 2>/dev/null || true

  setup=$OUT/warrener-desktop-windows-$arch-setup.exe
  makensis -V2 -DVERSION="$VERSION" -DVERSION4="$v4" -DARCH="$arch" -DSRC="$stage" -DOUTFILE="$PWD/$setup" \
    packaging/windows/warrener.nsi
  ls -la "$setup"
done
