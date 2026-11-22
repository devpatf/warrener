#!/usr/bin/env bash
# Runs INSIDE the desktop toolchain (deploy/server.Dockerfile, target desktop-toolchain) with the repo at /src.
# Frontend → frontend/dist (embedded), Go binary → build/bin, packages → build/packages.
set -euo pipefail
cd /src/desktop
: "${VERSION:=0.1.0~dev}"
: "${ARCH:=amd64}"

echo "==> frontend"
# Build in a scratch copy so the host's node_modules (with Playwright etc.) stay untouched.
FE=/tmp/frontend
rm -rf "$FE" && mkdir -p "$FE"
tar -C frontend --exclude=node_modules --exclude=dist --exclude=dist-mock -cf - . | tar -C "$FE" -xf -
(cd "$FE" && npm ci --no-audit --no-fund --loglevel=error && npm run build)
rm -rf frontend/dist && cp -r "$FE/dist" frontend/dist

if [ "${SKIP_TESTS:-0}" != 1 ]; then
  echo "==> go test (backend)"
  go test -count=1 ./internal/...
fi

echo "==> warrener-desktop $VERSION ($ARCH)"
mkdir -p build/bin build/packages
CGO_ENABLED=1 GOARCH="$ARCH" go build -tags production -trimpath -buildvcs=false \
  -ldflags "-s -w -X main.version=$VERSION" -o build/bin/warrener-desktop .
file build/bin/warrener-desktop

echo "==> validate desktop entry + metainfo"
desktop-file-validate packaging/dev.farnkopf.Warrener.desktop
appstreamcli validate --no-net --pedantic packaging/dev.farnkopf.Warrener.metainfo.xml || true

echo "==> packages"
rm -f build/packages/*
cd packaging
for fmt in deb rpm; do
  VERSION="$VERSION" ARCH="$ARCH" nfpm package -f nfpm.yaml -p "$fmt" -t ../build/packages/
done
