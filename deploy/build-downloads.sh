#!/bin/sh
# Assemble the server's DOWNLOADS_DIR (contracts §7). Runs inside deploy/server.Dockerfile (stage
# `downloads`) with the repo's deploy/ and go/bin at /src and the prebuilt files in $OUT:
#   wrn-linux-<arch>                     static wrn binaries (stage wrn)
#   warrener-desktop-<arch>.{deb,rpm}    Warrener Desktop packages (stage desktop, may be absent)
#   warrener-desktop-windows-<arch>-setup.exe  Windows installers (stage desktop-windows, may be absent)
#   warrener-android.apk                 Warrener for Android (release builds only, may be absent)
#   warrener-desktop-macos-universal.pkg Warrener for macOS installer (release builds only, may be absent)
# Adds wrn-<arch>.{deb,rpm}, install.sh, wrn.service, wrn@.service, SHA256SUMS and manifest.json.
#   OUT=/out PKG_VERSION=0.1.0 sh deploy/build-downloads.sh
set -eu
: "${OUT:?}" "${PKG_VERSION:?}"
SRC=${SRC:-/src}

for bin in "$OUT"/wrn-linux-*; do
  [ -e "$bin" ] || continue
  arch=${bin##*-}
  mkdir -p "$SRC/go/bin" && cp "$bin" "$SRC/go/bin/wrn"
  for fmt in deb rpm; do
    tmp=$(mktemp -d)
    (cd "$SRC/deploy/packaging" && VERSION="$PKG_VERSION" ARCH="$arch" nfpm package -f wrn.nfpm.yaml -p "$fmt" -t "$tmp/" >/dev/null)
    mv "$tmp"/*."$fmt" "$OUT/wrn-$arch.$fmt" && rmdir "$tmp"
  done
done
cp "$SRC/deploy/install.sh" "$SRC/deploy/systemd/wrn.service" "$SRC/deploy/systemd/wrn@.service" "$OUT/"

cd "$OUT"
rm -f SHA256SUMS manifest.json
sha256sum -- * > SHA256SUMS

# manifest.json: what the dashboard offers for download. File names are fixed ASCII, no escaping needed.
entry() { # name kind os arch format
  printf '    {"name": "%s", "kind": "%s", "os": "%s", "arch": "%s", "format": "%s", "size": %s, "sha256": "%s"}' \
    "$1" "$2" "$3" "$4" "$5" "$(wc -c < "$1" | tr -d ' ')" "$(sha256sum "$1" | cut -d' ' -f1)"
}
{
  printf '{\n  "version": "%s",\n  "files": [\n' "$PKG_VERSION"
  sep=''
  for f in warrener-desktop-*.deb warrener-desktop-*.rpm warrener-desktop-windows-*-setup.exe warrener-desktop-macos-*.pkg warrener-android.apk wrn-*.deb wrn-*.rpm wrn-linux-*; do
    [ -e "$f" ] || continue
    case $f in
      warrener-desktop-*) kind=desktop ;;
      warrener-android*) kind=mobile ;;
      *) kind=cli ;;
    esac
    os=linux
    case $f in
      *.deb) format=deb; a=${f%.deb} ;;
      *.rpm) format=rpm; a=${f%.rpm} ;;
      *-setup.exe) format=exe; os=windows; a=${f%-setup.exe} ;;
      *.apk) format=apk; os=android; a=universal ;;
      *.pkg) format=pkg; os=macos; a=${f%.pkg} ;;
      *) format=binary; a=$f ;;
    esac
    printf '%s' "$sep"; entry "$f" "$kind" "$os" "${a##*-}" "$format"; sep=',
'
  done
  printf '\n  ]\n}\n'
} > manifest.json
ls -la "$OUT"
