# syntax=docker/dockerfile:1
# wrn agent image — mainly for the gateway (hub): `wrn daemon --gateway`.
# Needs NET_ADMIN, its own network namespace, forwarding sysctls and UDP 51820 (see docker-compose.yml).
# Build from the repo root (compiles Go → hold the lock):
#   scripts/with-go-lock sudo docker build -f deploy/wrn.Dockerfile \
#     --build-arg VERSION=$(git describe --tags --always --dirty) --build-arg COMMIT=$(git rev-parse --short HEAD) -t warrener/wrn .
ARG GO_IMAGE=golang:1.27-alpine

# Cross-compiles on the build platform for TARGETARCH (multi-arch builds need no emulated Go compile).
FROM --platform=$BUILDPLATFORM ${GO_IMAGE} AS build
ARG VERSION=dev
ARG COMMIT=""
ARG TARGETARCH
ENV CGO_ENABLED=0 GOFLAGS=-p=4
WORKDIR /src
COPY go/go.mod go/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY go/ ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    GOARCH=${TARGETARCH:-amd64} go build -trimpath \
      -ldflags "-s -w -X github.com/devpatf/warrener/go/internal/version.Version=${VERSION} -X github.com/devpatf/warrener/go/internal/version.Commit=${COMMIT}" \
      -o /out/wrn ./cmd/wrn

FROM alpine:3.22
RUN apk add --no-cache wireguard-tools nftables iproute2 ca-certificates
COPY --from=build /out/wrn /usr/local/bin/wrn
# State (private key, gateway token, last applied map) must survive restarts.
VOLUME ["/var/lib/warrener"]
ENTRYPOINT ["/usr/local/bin/wrn", "daemon"]
