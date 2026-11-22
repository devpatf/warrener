#!/usr/bin/env bash
# Build Warrener Desktop + .deb/.rpm inside the toolchain container (no GTK headers needed on the host).
# Holds the machine-wide Go lock for the image build and the compile.
#   desktop/scripts/build-in-docker.sh            → desktop/build/{bin,packages}
#   VERSION=1.2.3 desktop/scripts/build-in-docker.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="${IMAGE:-warrener/desktop-build:latest}"
LOCK="$ROOT/scripts/with-go-lock"

if [[ -z "${VERSION:-}" ]]; then
  if tag="$(git -C "$ROOT" describe --tags --exact-match 2>/dev/null)"; then
    VERSION="${tag#v}"
  else
    VERSION="0.1.0~git$(git -C "$ROOT" rev-parse --short HEAD)"
  fi
fi
export VERSION

"$LOCK" sudo docker build -q -t "$IMAGE" --target desktop-toolchain -f "$ROOT/deploy/server.Dockerfile" "$ROOT" >/dev/null
"$LOCK" sudo docker run --rm --cpus "${CPUS:-6}" \
  -u "$(id -u):$(id -g)" \
  -e VERSION="$VERSION" -e ARCH="${ARCH:-amd64}" -e GOFLAGS="-p=4" \
  -v warrener-desktop-cache:/cache \
  -v "$ROOT:/src" \
  "$IMAGE" /src/desktop/scripts/build-linux.sh
ls -la "$ROOT/desktop/build/packages"
