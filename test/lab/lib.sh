# shellcheck shell=bash
# Shared settings and helpers for the Warrener lab (sourced by up.sh / verify.sh / down.sh).
# Runs on the workstation: talks HTTP to the server and drives the containers over ssh.
LAB_DIR=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$LAB_DIR/../.." && pwd)
# The hosts' real addresses are not in git: LABHUB=root@<ip> LABEDGE=root@<ip> test/lab/up.sh (192.0.2.x are placeholders).
LABHUB=${LABHUB:-root@192.0.2.103}
LABEDGE=${LABEDGE:-root@192.0.2.5}
LABHUB_IP=${LABHUB_IP:-${LABHUB#*@}}   # LAN address of labhub: dashboard URL and gateway endpoint
SRV=${SRV:-http://$LABHUB_IP:3300}
REMOTE_DIR=/opt/warrener-lab
# shellcheck disable=SC2034  # used by up.sh / down.sh
STAGING_DIR=/opt/warrener-staging  # CD staging stack on labhub (stopped while the lab runs)
STATE="$LAB_DIR/.state"          # admin password, cookie jar, API key (git-ignored)
WRN=${WRN:-$REPO/go/bin/wrn}     # local admin CLI (pure HTTP; never `wrn up/daemon` here)
ADMIN_EMAIL=admin@lab.warrener.test
DC="docker compose -p warrener-lab"
mkdir -p "$STATE"

log()  { printf '\033[1m==> %s\033[0m\n' "$*"; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
on_labhub() { ssh -o BatchMode=yes "$LABHUB" "$@"; }
on_labedge() { ssh -o BatchMode=yes "$LABEDGE" "$@"; }
# x <host> <service> <cmd…>: run a command in a lab container (no tty).
x() { local h=$1 svc=$2; shift 2; ssh -o BatchMode=yes "$( [ "$h" = labhub ] && echo "$LABHUB" || echo "$LABEDGE")" \
      "cd $REMOTE_DIR/$h && $DC exec -T $svc $(printf '%q ' "$@")"; }
adm() { WARRENER_API_KEY=$(cat "$STATE/api-key") "$WRN" --server "$SRV" "$@"; }
admin_password() {
  [ -s "$STATE/admin-password" ] || head -c 18 /dev/urandom | base64 | tr -d '/+=' > "$STATE/admin-password"
  cat "$STATE/admin-password"
}
# web session (cookie + CSRF header), like the dashboard
web_login() {
  curl -fsS -c "$STATE/cookies" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$(admin_password)\"}" "$SRV/api/v1/auth/login" >/dev/null
}
web() { local m=$1 p=$2; shift 2; curl -fsS -b "$STATE/cookies" -X "$m" -H 'X-Warrener-Client: web' \
        -H 'Content-Type: application/json' "$@" "$SRV/api/v1$p"; }
retry() { local tries=$1 i=0; shift; while [ "$i" -lt "$tries" ]; do "$@" >/dev/null 2>&1 && return 0; i=$((i+1)); sleep 2; done; "$@"; }
