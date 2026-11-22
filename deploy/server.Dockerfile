# syntax=docker/dockerfile:1
# Warrener server image: NestJS API + the built React dashboard (served via WEB_DIST_DIR) +
# the wrn binaries and install.sh (served via DOWNLOADS_DIR at /install.sh and /downloads/*).
# Build from the repo root (compiles Go → hold the lock); pass the version (otherwise wrn reports "dev"):
#   scripts/with-go-lock sudo docker build -f deploy/server.Dockerfile \
#     --build-arg VERSION=$(git describe --tags --always --dirty) --build-arg COMMIT=$(git rev-parse --short HEAD) -t warrener/server .
ARG NODE_IMAGE=node:24-trixie-slim
ARG GO_IMAGE=golang:1.27-alpine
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
COPY --from=wrn --chown=root:root /out/ downloads/
COPY --chown=root:root deploy/install.sh downloads/install.sh
COPY --chown=root:root deploy/systemd/wrn.service downloads/wrn.service
USER node
EXPOSE 3300
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3300)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
WORKDIR /app/server
CMD ["node", "dist/main.js"]
