# Tiny test image for the wrn container e2e (no Go compile here: the static
# binary is built locally under the Go lock and copied in).
FROM alpine:3.20
RUN apk add --no-cache wireguard-tools-wg nftables iproute2 bind-tools busybox-extras curl jq
COPY wrn /usr/local/bin/wrn
ENTRYPOINT ["/usr/local/bin/wrn"]
