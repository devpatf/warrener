# syntax=docker/dockerfile:1
# Toolchain image for Warrener Desktop (Wails v3, GTK4 + WebKitGTK 6.0) and its packages.
# The workstation has no GTK/WebKit dev headers, so the app is always built inside this image:
#   desktop/scripts/build-in-docker.sh        (builds the image, then runs desktop/scripts/build-linux.sh)
FROM node:24-trixie-slim AS node

FROM golang:1.27-trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      pkg-config libgtk-4-dev libwebkitgtk-6.0-dev libsoup-3.0-dev libx11-dev \
      file desktop-file-utils appstream \
 && rm -rf /var/lib/apt/lists/*

# Node from the official image (same major as the rest of the repo).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version

# nfpm builds the .deb/.rpm packages.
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
