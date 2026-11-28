#!/usr/bin/env bash
# Build the Windows installers inside the toolchain container (Go, Node, NSIS). Holds the machine-wide Go lock.
#   desktop/scripts/build-windows-in-docker.sh               → desktop/build/windows/*-setup.exe
#   VERSION=1.2.3 ARCHS=amd64 desktop/scripts/build-windows-in-docker.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${IMAGE:-warrener/desktop-windows-build:latest}"
LOCK="$ROOT/scripts/with-go-lock"

if [[ -z "${VERSION:-}" ]]; then
  if tag="$(git -C "$ROOT" describe --tags --exact-match 2>/dev/null)"; then
    VERSION="${tag#v}"
  else
    VERSION="0.1.0~git$(git -C "$ROOT" rev-parse --short HEAD)"
  fi
fi

"$LOCK" sudo docker build -q -t "$IMAGE" --target desktop-windows-toolchain -f "$ROOT/deploy/server.Dockerfile" "$ROOT" >/dev/null
"$LOCK" sudo docker run --rm --cpus "${CPUS:-6}" \
  -u "$(id -u):$(id -g)" \
  -e VERSION="$VERSION" -e ARCHS="${ARCHS:-amd64 arm64}" -e COMMIT="$(git -C "$ROOT" rev-parse --short HEAD)" -e GOFLAGS="-p=4" \
  -v warrener-desktop-cache:/cache \
  -v "$ROOT:/src" \
  "$IMAGE" /src/desktop/scripts/build-windows.sh
ls -la "$ROOT/desktop/build/windows"
