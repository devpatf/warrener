#!/bin/sh
# Warrener server installer: server (API + dashboard) + PostgreSQL, optionally the gateway, with Docker Compose
# from the GHCR images. Generates all secrets, creates the first admin and (with the gateway) its enrollment key.
#
#   curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh -s -- \
#     --url https://warrener.example.org --email admin@example.org --yes
#
# Run with --help for all options. Never overwrites an existing .env; --upgrade only bumps WARRENER_TAG.
set -eu

REPO=devpatf/warrener
RAW_BASE=https://raw.githubusercontent.com/$REPO
RELEASE_API=https://api.github.com/repos/$REPO/releases/latest
DOCS=https://github.com/$REPO/blob/main/deploy/README.md
PROJECT=warrener # compose project name (name: in docker-compose.yml)
PW_MIN=10        # server: BOOTSTRAP_ADMIN_PASSWORD must be at least 10 characters (config/configuration.ts)
PW_MAX=200       # server: password DTOs allow at most 200

usage() {
	cat <<'EOF'
Install the Warrener server with Docker Compose.

Usage: install-server.sh [options]
       curl -fsSL https://raw.githubusercontent.com/devpatf/warrener/main/deploy/install-server.sh | sh -s -- [options]

Options:
  --url URL                public https URL of the dashboard, e.g. https://warrener.example.org
  --email EMAIL            email of the first admin
  --admin-password PW      password of the first admin (at least 10 characters; visible in the process list,
                           prefer the env variable WARRENER_ADMIN_PASSWORD). Default: asked, or generated
                           and printed once at the end
  --dir DIR                installation directory (default /opt/warrener)
  --version X.Y.Z          release to install (default: the latest GitHub release, fallback "latest")
  --gateway                also run the gateway (WireGuard hub) on this host (default)
  --no-gateway             server and database only
  --gateway-endpoint H:P   public host:port peers dial (UDP), default <url host>:51820
  --gateway-key wgk_...    use this gateway enrollment key instead of creating one after the start
  --upgrade                existing installation: fetch the release's docker-compose.yml, set WARRENER_TAG,
                           pull and restart (keeps .env otherwise)
  --no-start               only write the files, do not pull or start anything
  -y, --yes                no questions: take flags and defaults, fail if something required is missing
  -h, --help               this help

Without --yes, missing values are asked for on the terminal (also with curl | sh).
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

# ── terminal ──
stty_off=0
cleanup() { if [ "$stty_off" = 1 ]; then stty echo </dev/tty 2>/dev/null || :; fi; }
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

has_tty() { (: </dev/tty) 2>/dev/null; }

# ask VAR "question" [default]
ask() {
	if [ -n "${3-}" ]; then printf '%s [%s]: ' "$2" "$3" >/dev/tty; else printf '%s: ' "$2" >/dev/tty; fi
	IFS= read -r _a </dev/tty || die "no input"
	[ -n "$_a" ] || _a=${3-}
	eval "$1=\$_a"
}

# ask_secret VAR "question"  (no echo)
ask_secret() {
	printf '%s: ' "$2" >/dev/tty
	stty_off=1
	stty -echo </dev/tty
	IFS= read -r _a </dev/tty || _a=
	stty echo </dev/tty
	stty_off=0
	printf '\n' >/dev/tty
	eval "$1=\$_a"
}

# confirm "question" y|n  → 0 for yes
confirm() {
	if [ "$2" = y ]; then _h='Y/n'; else _h='y/N'; fi
	printf '%s [%s] ' "$1" "$_h" >/dev/tty
	IFS= read -r _a </dev/tty || _a=
	[ -n "$_a" ] || _a=$2
	case $_a in [yY] | [yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

# ── options ──
url=
email=
admin_pw=${WARRENER_ADMIN_PASSWORD-}
dir=/opt/warrener
version=
gateway=
endpoint=
gateway_key=
upgrade=0
start=1
yes=0

need_arg() { [ $# -ge 2 ] || die "$1 needs a value (see --help)"; }
while [ $# -gt 0 ]; do
	case $1 in
	--*=*)
		_o=${1%%=*} _v=${1#*=}
		shift
		set -- "$_o" "$_v" "$@"
		continue
		;;
	esac
	case $1 in
	--url) need_arg "$@"; url=$2; shift 2 ;;
	--email) need_arg "$@"; email=$2; shift 2 ;;
	--admin-password) need_arg "$@"; admin_pw=$2; shift 2 ;;
	--dir) need_arg "$@"; dir=$2; shift 2 ;;
	--version) need_arg "$@"; version=$2; shift 2 ;;
	--gateway) gateway=1; shift ;;
	--no-gateway) gateway=0; shift ;;
	--gateway-endpoint) need_arg "$@"; endpoint=$2; shift 2 ;;
	--gateway-key) need_arg "$@"; gateway_key=$2; shift 2 ;;
	--upgrade) upgrade=1; shift ;;
	--no-start) start=0; shift ;;
	-y | --yes) yes=1; shift ;;
	-h | --help) usage; exit 0 ;;
	*) die "unknown option: $1 (see --help)" ;;
	esac
done

interactive=0
if [ "$yes" = 0 ] && has_tty; then interactive=1; fi

# Fail when a value is missing and nobody can be asked.
need_value() {
	[ "$interactive" = 1 ] && return 0
	if [ "$yes" = 1 ]; then die "$1 is required with --yes"; fi
	die "$1 is missing and there is no terminal to ask on: pass it as a flag, e.g.
  curl -fsSL $RAW_BASE/main/deploy/install-server.sh | sh -s -- --url https://warrener.example.org --email admin@example.org --yes"
}

# ── validation (print the problem, return 1) ──
check_url() {
	case $1 in
	https://?*) ;;
	http://?*) warn "$1 is not https: browsers and the apps need a TLS reverse proxy in production" ;;
	*) warn "the URL must start with https://"; return 1 ;;
	esac
	case $1 in *[!]A-Za-z0-9._~:/%[-]*) warn "the URL contains invalid characters"; return 1 ;; esac
	_rest=${1#*://}
	case $_rest in */*) warn "the URL must not have a path (only scheme, host and port)"; return 1 ;; esac
	[ -n "$(url_host "$1")" ] || { warn "the URL has no host"; return 1; }
}

url_host() {
	_hp=${1#*://}
	_hp=${_hp%%/*}
	case $_hp in
	\[*) printf '%s]' "${_hp%%]*}" ;;
	*) printf '%s' "${_hp%%:*}" ;;
	esac
}

check_email() {
	case $1 in
	*[!A-Za-z0-9.@_+%-]* | *@*@* | @* | *@) warn "invalid email address: $1"; return 1 ;;
	*@*.*) ;;
	*) warn "invalid email address: $1"; return 1 ;;
	esac
}

# The password goes single-quoted into .env (docker compose takes it literally there): no ' and no trailing \.
check_password() {
	if [ "${#1}" -lt "$PW_MIN" ]; then warn "the admin password needs at least $PW_MIN characters"; return 1; fi
	if [ "${#1}" -gt "$PW_MAX" ]; then warn "the admin password may have at most $PW_MAX characters"; return 1; fi
	case $1 in
	*\'*) warn "the admin password must not contain a single quote (')"; return 1 ;;
	*\\) warn "the admin password must not end with a backslash"; return 1 ;;
	esac
}

check_endpoint() {
	_port=${1##*:}
	_host=${1%:*}
	case $1 in *[!]A-Za-z0-9._:[-]*) warn "invalid gateway endpoint: $1"; return 1 ;; esac
	case $_port in '' | *[!0-9]*) warn "the gateway endpoint needs host:port, got: $1"; return 1 ;; esac
	if [ -z "$_host" ] || [ "$_host" = "$1" ] || [ "$_port" -lt 1 ] || [ "$_port" -gt 65535 ]; then
		warn "the gateway endpoint needs host:port, got: $1"
		return 1
	fi
}

# ── privileges ──
SUDO=
dir_writable() {
	_d=$dir
	while [ ! -e "$_d" ]; do _d=$(dirname "$_d"); done
	[ -d "$_d" ] && [ -w "$_d" ]
}
if [ "$(id -u)" -ne 0 ]; then
	_need=0
	dir_writable || _need=1
	if [ "$start" = 1 ] && ! docker info >/dev/null 2>&1; then _need=1; fi
	if [ "$_need" = 1 ]; then
		command -v sudo >/dev/null 2>&1 || die "run this as root (no sudo found), e.g. curl … | sudo sh -s -- …"
		SUDO=sudo
		say "Using sudo for $dir and Docker."
	fi
fi
as_root() { if [ -n "$SUDO" ]; then sudo "$@"; else "$@"; fi; }

# put_file PATH MODE < content  (atomic, never world-readable while being written)
put_file() {
	# shellcheck disable=SC2016 # expanded by the inner shell
	as_root sh -c 'umask 077; t="$1.tmp.$$"; cat >"$t" && chmod "$2" "$t" && mv -f "$t" "$1"' sh "$1" "$2"
}

# ── tools ──
command -v curl >/dev/null 2>&1 || die "curl is required (apt install curl / dnf install curl)"
if command -v openssl >/dev/null 2>&1; then
	rand_b64() { openssl rand -base64 "$1" | tr -d '\n'; }
elif command -v base64 >/dev/null 2>&1 && [ -r /dev/urandom ]; then
	rand_b64() { dd if=/dev/urandom bs="$1" count=1 2>/dev/null | base64 | tr -d '\n'; }
else
	die "openssl (or base64 and /dev/urandom) is required to generate secrets"
fi
rand_alnum() { rand_b64 48 | tr -dc 'A-Za-z0-9' | cut -c "1-$1"; }

dk() { as_root docker "$@"; }
dc() { dk compose --project-directory "$dir" -f "$dir/docker-compose.yml" "$@"; }

check_docker() {
	if ! command -v docker >/dev/null 2>&1; then
		_hint="Install Docker Engine with the Compose v2 plugin: https://docs.docker.com/engine/install/
  (quick way: curl -fsSL https://get.docker.com | sudo sh), then run this installer again,
  or pass --no-start to only write the files."
		[ "$interactive" = 1 ] || die "Docker is not installed. $_hint"
		say "Docker is not installed."
		confirm "Install it now with Docker's convenience script (https://get.docker.com)?" n || die "$_hint"
		curl -fsSL https://get.docker.com | as_root sh || die "the Docker installation failed"
		if command -v systemctl >/dev/null 2>&1; then as_root systemctl enable --now docker || :; fi
	fi
	dk info >/dev/null 2>&1 || die "cannot reach the Docker daemon (is it running? systemctl start docker)"
	dk compose version >/dev/null 2>&1 ||
		die "Docker Compose v2 is missing (docker compose …): install the docker-compose-plugin package, see https://docs.docker.com/compose/install/linux/"
}

# ── .env editing (text in $env_text; values are passed through the environment, no escaping issues) ──
env_put() {
	env_text=$(printf '%s\n' "$env_text" | K=$1 V=$2 awk '
		BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"] }
		index($0, k "=") == 1 { if (!done) print k "=" v; done = 1; next }
		{ print }
		END { if (!done) print k "=" v }')
}
env_get() { printf '%s\n' "$env_text" | sed -n "s/^$1=//p" | tail -n 1; }

fetch() { curl -fsSL --retry 2 --max-time 60 "$1"; }

resolve_version() {
	if [ -z "$version" ]; then
		version=$(curl -fsSL --max-time 15 -H 'Accept: application/vnd.github+json' "$RELEASE_API" 2>/dev/null |
			sed -n 's/^ *"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1) || version=
		if [ -z "$version" ]; then
			warn "could not determine the latest release from GitHub, using the image tag \"latest\""
			version=latest
		fi
	fi
	version=${version#v}
	case $version in '' | *[!A-Za-z0-9._-]*) die "invalid version: $version" ;; esac
	if [ "$version" = latest ]; then ref=main; else ref=v$version; fi
}

# Downloads docker-compose.yml and .env.example of $ref into $compose_yml / $env_example.
download_files() {
	say "Downloading docker-compose.yml and .env.example ($ref) …"
	compose_yml=$(fetch "$RAW_BASE/$ref/deploy/docker-compose.yml") ||
		die "cannot download deploy/docker-compose.yml for $ref (does the release v${version} exist? see https://github.com/$REPO/releases)"
	env_example=$(fetch "$RAW_BASE/$ref/deploy/.env.example") || die "cannot download deploy/.env.example for $ref"
	case $compose_yml in *services:*) ;; *) die "the downloaded docker-compose.yml looks wrong" ;; esac
	case $env_example in *PUBLIC_URL=*) ;; *) die "the downloaded .env.example looks wrong" ;; esac
}

start_stack() { # [compose pull options, e.g. --profile gateway]
	say "Pulling images …"
	dc "$@" pull --quiet || die "docker compose pull failed"
	say "Starting (waiting until healthy) …"
	dc up -d --wait || die "the stack did not become healthy: see  cd $dir && docker compose ps; docker compose logs server"
}

# ── upgrade ──
if [ "$upgrade" = 1 ]; then
	as_root test -f "$dir/.env" || die "no $dir/.env: nothing to upgrade (run without --upgrade to install)"
	resolve_version
	env_text=$(as_root cat "$dir/.env")
	old=$(env_get WARRENER_TAG)
	say "Upgrading $dir: WARRENER_TAG ${old:-latest} → $version"
	if [ "$interactive" = 1 ]; then confirm "Continue?" y || die "aborted"; fi
	[ "$start" = 0 ] || check_docker
	download_files
	if as_root test -f "$dir/docker-compose.yml"; then
		as_root cp -p "$dir/docker-compose.yml" "$dir/docker-compose.yml.bak"
	fi
	printf '%s\n' "$compose_yml" | put_file "$dir/docker-compose.yml" 644
	printf '%s\n' "$env_example" | put_file "$dir/.env.example" 644
	env_put WARRENER_TAG "$version"
	printf '%s\n' "$env_text" | put_file "$dir/.env" 600
	if [ "$start" = 1 ]; then
		start_stack
		say "Warrener $version is running ($dir). The previous compose file is in docker-compose.yml.bak."
	else
		say "Updated $dir (not started). Start with: cd $dir && docker compose pull && docker compose up -d --wait"
	fi
	exit 0
fi

# ── install ──
if as_root test -e "$dir/.env"; then
	die "$dir/.env already exists — not touching it (it holds the secrets of an installation).
  Update that installation:  install-server.sh --upgrade [--version X.Y.Z] --dir $dir
  Fresh install elsewhere:   install-server.sh --dir /path/to/new/dir"
fi

if [ -z "$url" ]; then need_value --url; fi
while :; do
	if [ -z "$url" ]; then ask url "Public URL of the dashboard (https://…)"; fi
	url=$(printf '%s' "$url" | sed 's#/*$##')
	check_url "$url" && break
	[ "$interactive" = 1 ] || die "invalid --url: $url"
	url=
done
host=$(url_host "$url")

if [ -z "$email" ]; then need_value --email; fi
while :; do
	if [ -z "$email" ]; then ask email "Email of the first admin"; fi
	email=$(printf '%s' "$email" | tr '[:upper:]' '[:lower:]')
	check_email "$email" && break
	[ "$interactive" = 1 ] || die "invalid --email: $email"
	email=
done

pw_generated=0
if [ -n "$admin_pw" ]; then
	check_password "$admin_pw" || die "invalid admin password"
elif [ "$interactive" = 1 ]; then
	while :; do
		ask_secret admin_pw "Admin password (at least $PW_MIN characters, empty = generate one)"
		[ -n "$admin_pw" ] || break
		check_password "$admin_pw" || continue
		_again=
		ask_secret _again "Repeat the admin password"
		[ "$admin_pw" = "$_again" ] && break
		warn "the passwords do not match"
	done
fi
if [ -z "$admin_pw" ]; then
	admin_pw=$(rand_alnum 20)
	pw_generated=1
fi

if [ -n "$gateway_key" ]; then
	case $gateway_key in wgk_?*) ;; *) die "--gateway-key must be a gateway enrollment key (wgk_…)" ;; esac
	gateway=1
fi
if [ -z "$gateway" ]; then
	gateway=1
	if [ "$interactive" = 1 ]; then
		confirm "Run the gateway (WireGuard hub, UDP port open to the internet) on this host too?" y || gateway=0
	fi
fi
if [ "$gateway" = 1 ]; then
	if [ -z "$endpoint" ] && [ "$interactive" = 1 ]; then
		ask endpoint "Public host:port peers dial for the gateway (UDP)" "$host:51820"
	fi
fi
[ -n "$endpoint" ] || endpoint=$host:51820
check_endpoint "$endpoint" || die "invalid --gateway-endpoint"

resolve_version

if [ "$start" = 1 ]; then
	check_docker
	if dk volume inspect "${PROJECT}_pgdata" >/dev/null 2>&1; then
		die "the Docker volume ${PROJECT}_pgdata already exists: a previous installation's database, encrypted with
  that installation's secrets. Restore its .env into $dir and use --upgrade, or — only if its data is not
  needed — remove it first: docker volume rm ${PROJECT}_pgdata ${PROJECT}_gateway-state"
	fi
fi

download_files

say ""
say "Warrener server installation"
say "  directory:  $dir"
say "  version:    $version"
say "  URL:        $url"
say "  admin:      $email"
if [ "$gateway" = 1 ]; then say "  gateway:    yes, endpoint $endpoint"; else say "  gateway:    no"; fi
if [ "$start" = 1 ]; then say "  start:      yes"; else say "  start:      no (--no-start)"; fi
say ""
if [ "$interactive" = 1 ]; then confirm "Install?" y || die "aborted"; fi

# secrets (never printed)
pg_pw=$(rand_alnum 32)
master_key=$(rand_b64 32)
jwt_secret=$(rand_b64 48)
[ "${#pg_pw}" -eq 32 ] && [ "${#master_key}" -eq 44 ] && [ "${#jwt_secret}" -ge 64 ] ||
	die "could not generate random secrets"

env_text=$env_example
env_put POSTGRES_PASSWORD "$pg_pw"
env_put WARRENER_TAG "$version"
env_put PUBLIC_URL "$url"
env_put MASTER_ENCRYPTION_KEY "$master_key"
env_put JWT_SECRET "$jwt_secret"
env_put BOOTSTRAP_ADMIN_EMAIL "$email"
env_put BOOTSTRAP_ADMIN_PASSWORD "'$admin_pw'"
env_put WARRENER_GATEWAY_ENDPOINT "$endpoint"
if [ -n "$gateway_key" ]; then
	env_put WARRENER_GATEWAY_KEY "$gateway_key"
	env_put COMPOSE_PROFILES gateway
else
	env_put COMPOSE_PROFILES "" # the gateway needs a key first (created below after the start)
fi
port=$(env_get PORT)
port=${port:-3300}
bind=$(env_get SERVER_BIND)
case $bind in '' | 0.0.0.0 | '::' | '[::]') bind=127.0.0.1 ;; esac

as_root mkdir -p "$dir"
printf '%s\n' "$compose_yml" | put_file "$dir/docker-compose.yml" 644
printf '%s\n' "$env_example" | put_file "$dir/.env.example" 644
printf '%s\n' "$env_text" | put_file "$dir/.env" 600
say "Wrote $dir/docker-compose.yml and $dir/.env (mode 600)."

# ── start, verify the admin, create the gateway key ──
api=http://$bind:$port/api/v1
json_str() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/	/\\t/g'; }
cookie=
api_login() {
	_hdr=$(printf '{"email":"%s","password":"%s"}' "$(json_str "$email")" "$(json_str "$admin_pw")" |
		curl -fsS --max-time 20 -o /dev/null -D - -H 'Content-Type: application/json' \
			-H 'X-Warrener-Client: web' --data-binary @- "$api/auth/login") || return 1
	cookie=$(printf '%s\n' "$_hdr" | tr -d '\r' |
		sed -n 's/^[Ss][Ee][Tt]-[Cc][Oo][Oo][Kk][Ii][Ee]: *\(wrn_session=[^;]*\).*/\1/p' | head -n 1)
	[ -n "$cookie" ]
}
api_post() { # path json → response body (session cookie via stdin, not in the process list)
	printf 'Cookie: %s\n' "$cookie" | curl -fsS --max-time 20 -H @- -H 'X-Warrener-Client: web' \
		-H 'Content-Type: application/json' --data "$2" "$api$1"
}

gw_note=
if [ "$start" = 1 ]; then
	if [ "$gateway" = 1 ]; then start_stack --profile gateway; else start_stack; fi
	if api_login; then
		if [ "$gateway" = 1 ] && [ -z "$gateway_key" ]; then
			_resp=$(api_post /enrollment-keys '{"kind":"gateway","name":"gateway (installer)","reusable":false}') || _resp=
			gateway_key=$(printf '%s' "$_resp" | sed -n 's/.*"token": *"\(wgk_[^"]*\)".*/\1/p')
			if [ -n "$gateway_key" ]; then
				env_put WARRENER_GATEWAY_KEY "$gateway_key"
				env_put COMPOSE_PROFILES gateway
			else
				gw_note="could not create the gateway key automatically"
			fi
		fi
		api_post /auth/logout '{}' >/dev/null 2>&1 || :
		# The admin exists now: the bootstrap credentials are not needed in .env any more.
		env_put BOOTSTRAP_ADMIN_EMAIL ""
		env_put BOOTSTRAP_ADMIN_PASSWORD ""
		printf '%s\n' "$env_text" | put_file "$dir/.env" 600
		say "Admin $email created; applying the final configuration …"
		dc up -d --wait || die "the stack did not become healthy: see  cd $dir && docker compose ps; docker compose logs"
	else
		warn "could not sign in as $email at $api (see docker compose logs server); BOOTSTRAP_ADMIN_* stay in .env"
		if [ "$gateway" = 1 ] && [ -z "$gateway_key" ]; then gw_note="the gateway key was not created"; fi
	fi
elif [ "$gateway" = 1 ] && [ -z "$gateway_key" ]; then
	gw_note="the gateway needs an enrollment key"
fi

# ── summary ──
say ""
if [ "$start" = 1 ]; then say "Warrener $version is running in $dir."; else say "Warrener $version is installed in $dir (not started)."; fi
say ""
say "  Dashboard:  $url"
say "  Admin:      $email"
if [ "$pw_generated" = 1 ]; then
	say "  Password:   $admin_pw"
	say "              (generated, shown only this once: store it now)"
fi
say ""
if [ "$start" = 0 ]; then
	say "Start it:     cd $dir && docker compose pull && docker compose up -d --wait"
	say "              (the first start creates the admin; then remove BOOTSTRAP_ADMIN_* from .env)"
fi
say "Back up:      MASTER_ENCRYPTION_KEY from $dir/.env (it encrypts the secrets in the database; without it a"
say "              database backup is useless) and the Docker volume ${PROJECT}_pgdata."
say "TLS proxy:    the server listens on http://$bind:$port only. Put a TLS reverse proxy (Caddy, Traefik,"
say "              nginx …) in front that serves $url and forwards to $bind:$port:"
say "              $DOCS#1-server"
if [ "$gateway" = 1 ]; then
	say "Gateway:      open UDP 51820 on this host (and forward it to this host if $endpoint is behind NAT);"
	say "              peers dial $endpoint."
	if [ -n "$gw_note" ]; then
		say "              Note: $gw_note. Dashboard → Gateway → Create gateway key, then in $dir/.env set"
		say "              WARRENER_GATEWAY_KEY=wgk_… and COMPOSE_PROFILES=gateway; docker compose up -d --wait"
	else
		say "              The enrollment key is used once; watch it enroll: docker compose logs -f gateway"
	fi
	say "              $DOCS#3-gateway"
fi
say "Next:         sign in, enable TOTP under Settings, enroll machines and connect people: $DOCS"
