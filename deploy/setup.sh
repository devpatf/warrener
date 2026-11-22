#!/bin/sh
# Create deploy/.env for the registry stack with fresh secrets (never overwrites an existing .env).
#   ./setup.sh https://warrener.example.org [gw.example.org:51820]
#   docker login ghcr.io && docker compose up -d
set -eu
cd "$(dirname "$0")"

[ $# -ge 1 ] || { echo "usage: $0 <public https url> [gateway endpoint host:port]" >&2; exit 2; }
url=$1
endpoint=${2:-$(printf '%s' "$url" | sed -E 's#^[a-z]+://##; s#[:/].*$##'):51820}

[ -e .env ] && { echo ".env already exists — not touching it" >&2; exit 1; }
[ -f .env.example ] || { echo ".env.example missing (copy it next to docker-compose.yml)" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }

umask 077
sed -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 24)|" \
    -e "s|^PUBLIC_URL=.*|PUBLIC_URL=$url|" \
    -e "s|^MASTER_ENCRYPTION_KEY=.*|MASTER_ENCRYPTION_KEY=$(openssl rand -base64 32)|" \
    -e "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')|" \
    -e "s|^WARRENER_GATEWAY_ENDPOINT=.*|WARRENER_GATEWAY_ENDPOINT=$endpoint|" \
    .env.example > .env

echo "wrote $(pwd)/.env (PUBLIC_URL=$url, gateway endpoint $endpoint)"
echo "back up MASTER_ENCRYPTION_KEY from it — it encrypts the secrets in the database"
echo "next: docker login ghcr.io && docker compose up -d"
