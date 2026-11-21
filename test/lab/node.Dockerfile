# Lab node image: the production agent image (deploy/wrn.Dockerfile) plus test tools.
# No Go compile here — build warrener/wrn:lab first (scripts/with-go-lock …), then:
#   sudo docker build -f test/lab/node.Dockerfile -t warrener-lab/node:latest test/lab
ARG BASE=warrener/wrn:lab
FROM ${BASE}
RUN apk add --no-cache bind-tools busybox-extras curl jq iptables ip6tables iputils-ping
COPY lab-entry.sh /usr/local/bin/lab-entry.sh
ENTRYPOINT ["/usr/local/bin/lab-entry.sh"]
