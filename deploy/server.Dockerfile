# syntax=docker/dockerfile:1
# check=skip=FromPlatformFlagConstDisallowed
# Warrener server image: NestJS API + the built React dashboard (served via WEB_DIST_DIR) + the
# downloads (served via DOWNLOADS_DIR at /install.sh and /downloads/*, contracts §7): wrn binaries and
# .deb/.rpm, Warrener Desktop .deb/.rpm, install.sh, manifest.json.
# Build from the repo root (compiles Go → hold the lock); pass the version (otherwise wrn reports "dev"):
#   scripts/with-go-lock sudo docker build -f deploy/server.Dockerfile \
#     --build-arg VERSION=$(git describe --tags --always --dirty) --build-arg COMMIT=$(git rev-parse --short HEAD) -t warrener/server .
# --build-arg DESKTOP=none skips Warrener Desktop (the GTK4/WebKitGTK toolchain is large).
# --target desktop-toolchain is the toolchain image desktop/scripts/build-in-docker.sh uses.
# --target desktop-dist --build-arg DESKTOP_ARCH=arm64 -o type=local,dest=dist exports only the Warrener Desktop
# packages + binary tarball for that architecture (release workflow; build natively, cgo does not cross-compile).
# --build-arg DESKTOP_WINDOWS=none skips the Windows installers (cross-compiled, NSIS; desktop/scripts/build-windows.sh);
# --target desktop-windows-dist -o type=local,dest=dist exports only them.
ARG NODE_IMAGE=node:24-trixie-slim
ARG GO_IMAGE=golang:1.27-alpine
ARG DESKTOP=build
ARG DESKTOP_ARCH=amd64
ARG DESKTOP_WINDOWS=build
# Build stages run on the build platform (dashboard/TypeScript output is platform-independent, wrn is
# cross-compiled); only prod-deps (native modules) and the runtime use the target platform.

# ── package manifests only (keeps the npm layer cached; tolerates a missing web/) ─
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS manifests
WORKDIR /src
COPY . .
RUN mkdir -p /out && cp package.json package-lock.json /out/ \
 && for ws in server web; do if [ -f $ws/package.json ]; then mkdir -p /out/$ws && cp $ws/package.json /out/$ws/; fi; done

# ── npm dependencies (root workspaces: server + web) ─────────────────────────
# Install scripts follow the root package.json "allowScripts" policy (argon2 prebuilds yes, @scarf/scarf no).
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY --from=manifests /out/ ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

# ── build dashboard + server ─────────────────────────────────────────────────
FROM deps AS build
COPY . /src
RUN cp -r /src/server/. ./server/ \
 && if [ -f /src/web/package.json ]; then mkdir -p web && cp -r /src/web/. ./web/ && npm run build --workspace web; \
    else mkdir -p web/dist && echo '<!doctype html><title>Warrener</title><p>Dashboard not built.</p>' > web/dist/index.html; fi \
 && npm run build --workspace server

# ── production node_modules for the server only ─────────────────────────────
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY --from=manifests /out/ ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --workspace server --no-audit --no-fund \
 && mkdir -p node_modules server/node_modules

# ── wrn binaries for /downloads (static, cross-compiled; skipped while go/ is absent) ─
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS wrn
ARG VERSION=""
ARG COMMIT=""
ENV CGO_ENABLED=0 GOFLAGS=-p=4
COPY . /src
WORKDIR /src/go
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    mkdir -p /out && if [ -f go.mod ]; then \
      for arch in amd64 arm64; do \
        GOARCH=$arch go build -trimpath \
          -ldflags "-s -w -X github.com/devpatf/warrener/go/internal/version.Version=${VERSION:-dev} -X github.com/devpatf/warrener/go/internal/version.Commit=${COMMIT}" \
          -o /out/wrn-linux-$arch ./cmd/wrn || exit 1; \
      done && cd /out && sha256sum wrn-linux-* > SHA256SUMS; \
    else echo "go/ not present: image ships without wrn binaries"; fi

# ── Warrener Desktop toolchain (Wails v3, GTK4 + WebKitGTK 6.0, nfpm) ─────────
FROM --platform=linux/${DESKTOP_ARCH} ${NODE_IMAGE} AS desktop-node
FROM --platform=linux/${DESKTOP_ARCH} golang:1.27-trixie AS desktop-toolchain
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      pkg-config libgtk-4-dev libwebkitgtk-6.0-dev libsoup-3.0-dev libx11-dev \
      file desktop-file-utils appstream \
 && rm -rf /var/lib/apt/lists/*
# Node from the official image (same major as the rest of the repo).
COPY --from=desktop-node /usr/local/bin/node /usr/local/bin/node
COPY --from=desktop-node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version
ARG NFPM_VERSION=v2.49.0
RUN GOFLAGS=-p=4 go install github.com/goreleaser/nfpm/v2/cmd/nfpm@${NFPM_VERSION} \
 && mv /go/bin/nfpm /usr/local/bin/nfpm && rm -rf /root/.cache /go/pkg
# Shared, world-writable cache dir: mount a named volume here and run as the host user.
RUN mkdir -p /cache && chmod 1777 /cache
ENV GOTOOLCHAIN=local \
    GOCACHE=/cache/go-build \
    GOMODCACHE=/cache/gomod \
    npm_config_cache=/cache/npm \
    HOME=/tmp
WORKDIR /src

# ── Warrener Desktop packages + binary tarball (DESKTOP_ARCH; tests run in CI, not here) ──
FROM desktop-toolchain AS desktop-build
ARG VERSION=""
ARG COMMIT=""
ARG DESKTOP_ARCH
COPY go /src/go
COPY desktop /src/desktop
COPY package.json /src/package.json
RUN --mount=type=cache,target=/cache \
    . /src/desktop/scripts/pkg-version.sh && export VERSION="$PKG_VERSION" ARCH="$DESKTOP_ARCH" \
 && SKIP_TESTS=1 GOFLAGS=-p=4 /src/desktop/scripts/build-linux.sh \
 && mkdir -p /out && for f in /src/desktop/build/packages/*; do \
      case $f in *.deb) cp "$f" "/out/warrener-desktop-$ARCH.deb" ;; *.rpm) cp "$f" "/out/warrener-desktop-$ARCH.rpm" ;; esac; \
    done \
 && sh /src/desktop/scripts/tarball.sh "/out/warrener-desktop-linux-$ARCH.tar.gz" \
 && ls -la /out

# Only the desktop files (release workflow: -o type=local).
FROM scratch AS desktop-dist
COPY --from=desktop-build /out/ /

FROM ${GO_IMAGE} AS desktop-none
RUN mkdir -p /out

FROM desktop-${DESKTOP} AS desktop

# ── Warrener for Windows: installers for amd64 + arm64 (cross-compiled, no cgo; NSIS) ─
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS windows-node
FROM --platform=$BUILDPLATFORM golang:1.27-trixie AS desktop-windows-toolchain
RUN apt-get update \
 && apt-get install -y --no-install-recommends nsis unzip file \
 && rm -rf /var/lib/apt/lists/*
COPY --from=windows-node /usr/local/bin/node /usr/local/bin/node
COPY --from=windows-node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && makensis -VERSION
RUN mkdir -p /cache && chmod 1777 /cache
ENV GOTOOLCHAIN=local \
    GOCACHE=/cache/go-build \
    GOMODCACHE=/cache/gomod \
    npm_config_cache=/cache/npm \
    HOME=/tmp
WORKDIR /src

FROM desktop-windows-toolchain AS desktop-windows-build
ARG VERSION=""
ARG COMMIT=""
COPY go /src/go
COPY desktop /src/desktop
COPY package.json LICENSE /src/
RUN --mount=type=cache,target=/cache \
    . /src/desktop/scripts/pkg-version.sh && export VERSION="$PKG_VERSION" COMMIT \
 && GOFLAGS=-p=4 /src/desktop/scripts/build-windows.sh \
 && mkdir -p /out && cp /src/desktop/build/windows/*-setup.exe /out/ && ls -la /out

FROM scratch AS desktop-windows-dist
COPY --from=desktop-windows-build /out/ /

FROM ${GO_IMAGE} AS desktop-windows-none
RUN mkdir -p /out

FROM desktop-windows-${DESKTOP_WINDOWS} AS desktop-windows

# ── downloads: wrn .deb/.rpm, install.sh, SHA256SUMS, manifest.json ──────────
FROM --platform=$BUILDPLATFORM goreleaser/nfpm:v2.49.0 AS nfpm
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS downloads
ARG VERSION=""
ARG COMMIT=""
COPY --from=nfpm /usr/bin/nfpm /usr/local/bin/nfpm
COPY package.json /src/package.json
COPY deploy /src/deploy
COPY desktop/scripts/pkg-version.sh /src/desktop/scripts/pkg-version.sh
COPY --from=wrn /out/ /out/
COPY --from=desktop /out/ /out/
COPY --from=desktop-windows /out/ /out/
# Packages only the release workflow builds (signed Android APK, macOS installer) arrive in deploy/release-dist
# (empty in local builds).
COPY deploy/release-dist/ /tmp/release-dist/
RUN for f in /tmp/release-dist/*.apk /tmp/release-dist/*.pkg; do [ -e "$f" ] && cp "$f" /out/; done; rm -rf /tmp/release-dist \
 && rm -f /out/SHA256SUMS && . /src/desktop/scripts/pkg-version.sh && OUT=/out PKG_VERSION="$PKG_VERSION" sh /src/deploy/build-downloads.sh

# ── runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
# empty → the server reports its package.json version
ARG VERSION=""
ENV WARRENER_VERSION=${VERSION} \
    NODE_ENV=production \
    PORT=3300 \
    WEB_DIST_DIR=/app/web/dist \
    DOWNLOADS_DIR=/app/downloads
WORKDIR /app
COPY --from=prod-deps --chown=root:root /app/node_modules node_modules
COPY --from=prod-deps --chown=root:root /app/server/node_modules server/node_modules
COPY --chown=root:root server/package.json server/
COPY --from=build --chown=root:root /app/server/dist server/dist
COPY --from=build --chown=root:root /app/web/dist web/dist
COPY --from=downloads --chown=root:root /out/ downloads/
USER node
EXPOSE 3300
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3300)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
WORKDIR /app/server
CMD ["node", "dist/main.js"]
