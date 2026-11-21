# syntax=docker/dockerfile:1
# Warrener server image: NestJS API + the built React dashboard (served via WEB_DIST_DIR) +
# the wrn binaries and install.sh (served via DOWNLOADS_DIR at /install.sh and /downloads/*).
# Build from the repo root (compiles Go → hold the lock):
#   scripts/with-go-lock sudo docker build -f deploy/server.Dockerfile -t warrener/server .
ARG NODE_IMAGE=node:24-trixie-slim
ARG GO_IMAGE=golang:1.27-alpine

# ── npm dependencies (root workspaces: server + web) ─────────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY server/package.json server/
COPY web/package.json web/
RUN --mount=type=cache,target=/root/.npm \
    if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi

# ── build dashboard + server ─────────────────────────────────────────────────
FROM deps AS build
COPY server server
COPY web web
RUN npm run build --workspace web && npm run build --workspace server

# ── production node_modules for the server only ─────────────────────────────
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json* ./
COPY server/package.json server/
COPY web/package.json web/
RUN --mount=type=cache,target=/root/.npm \
    if [ -f package-lock.json ]; then npm ci --omit=dev --workspace server --include-workspace-root=false --no-audit --no-fund; \
    else npm install --omit=dev --workspace server --no-audit --no-fund; fi \
 && mkdir -p node_modules server/node_modules

# ── wrn binaries for /downloads (static, cross-compiled) ─────────────────────
FROM ${GO_IMAGE} AS wrn
ARG VERSION=dev
ENV CGO_ENABLED=0 GOFLAGS=-p=4
WORKDIR /src
COPY go/go.mod go/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY go/ ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    for arch in amd64 arm64; do \
      GOARCH=$arch go build -trimpath \
        -ldflags "-s -w -X github.com/devpatf/warrener/go/internal/version.Version=${VERSION}" \
        -o /out/wrn-linux-$arch ./cmd/wrn || exit 1; \
    done \
 && cd /out && sha256sum wrn-linux-* > SHA256SUMS

# ── runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    PORT=3300 \
    WEB_DIST_DIR=/app/web/dist \
    DOWNLOADS_DIR=/app/downloads
WORKDIR /app
COPY --from=prod-deps --chown=root:root /app/node_modules node_modules
COPY --from=prod-deps --chown=root:root /app/server/node_modules server/node_modules
COPY --chown=root:root server/package.json server/
COPY --from=build --chown=root:root /app/server/dist server/dist
COPY --from=build --chown=root:root /app/web/dist web/dist
COPY --from=wrn --chown=root:root /out/ downloads/
COPY --chown=root:root deploy/install.sh downloads/install.sh
COPY --chown=root:root deploy/systemd/wrn.service downloads/wrn.service
USER node
EXPOSE 3300
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3300)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
WORKDIR /app/server
CMD ["node", "dist/main.js"]
