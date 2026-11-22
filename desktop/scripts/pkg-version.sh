# shellcheck shell=sh
# Sourced: sets PKG_VERSION (valid for .deb and .rpm) from VERSION / COMMIT.
#   v1.2.3 → 1.2.3   v0.1.0-3-gabc1234 → 0.1.0+3+gabc1234
#   anything else (a bare commit like 774e4f8, dev, "") → <package.json version>~git<commit>
_pv=${VERSION:-}
_pv=${_pv#v}
case $_pv in
  [0-9]*.[0-9]*) PKG_VERSION=$(printf '%s' "$_pv" | tr '-' '+') ;;
  *)
    _pb=$(sed -n 's/^  "version": "\([^"]*\)",*$/\1/p' "${PKG_JSON:-/src/package.json}" | head -n1)
    PKG_VERSION="${_pb:-0.0.0}~git${COMMIT:-${_pv:-dev}}"
    ;;
esac
export PKG_VERSION
