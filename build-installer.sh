#!/usr/bin/env bash
# =============================================================================
#  Builds the single-file installer: dist/workbuddy-proxy-installer.run
#
#  The result is one self-contained script. It carries the source tree and the
#  service template inside itself, so it can be copied to any Linux machine and
#  run with `sh workbuddy-proxy-installer.run`. Nothing else has to travel with
#  it, and no network is needed to read it.
#
#  Usage:
#      ./build-installer.sh            build the .run file
#      ./build-installer.sh --test    build it, then install it into a
#                                     throwaway prefix and remove it again
# =============================================================================

set -Eeuo pipefail

readonly HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly OUT_DIR="$HERE/dist"
readonly OUT="$OUT_DIR/workbuddy-proxy-installer.run"
readonly VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$HERE/package.json" | head -n1)"

die() { printf '\n%s\n\n' "$*" >&2; exit 1; }

[ -f "$HERE/install.sh" ] || die "install.sh is missing"
[ -f "$HERE/workbuddy-proxy.service" ] || die "workbuddy-proxy.service is missing"
[ -d "$HERE/src" ] || die "src/ is missing"

command -v tar >/dev/null 2>&1 || die "tar is required to build the installer"

mkdir -p "$OUT_DIR"

TMP="$(mktemp -d)"

# A fixed timestamp keeps two builds of the same sources identical.
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1796346000}"
trap 'rm -rf "$TMP"' EXIT

# The payload is a gzipped tar of exactly the files a machine needs.
mkdir -p "$TMP/payload"
cp -R "$HERE/src" "$TMP/payload/src"
cp -f "$HERE/install.sh" "$TMP/payload/install.sh"
cp -f "$HERE/workbuddy-proxy.service" "$TMP/payload/workbuddy-proxy.service"
cp -f "$HERE/package.json" "$TMP/payload/package.json"
[ -f "$HERE/README.md" ] && cp -f "$HERE/README.md" "$TMP/payload/README.md"
[ -f "$HERE/INSTALL.md" ] && cp -f "$HERE/INSTALL.md" "$TMP/payload/INSTALL.md"
[ -f "$HERE/UNINSTALL.md" ] && cp -f "$HERE/UNINSTALL.md" "$TMP/payload/UNINSTALL.md"

tar -czf "$TMP/payload.tar.gz" -C "$TMP/payload" .

{
  cat <<'HEADER'
#!/bin/sh
# =============================================================================
#  WorkBuddy Proxy — single-file installer
#
#  This file contains the whole program. Copy it to a Linux machine and run:
#
#      sudo sh workbuddy-proxy-installer.run
#
#  It installs the proxy, registers it with the machine's init system, makes it
#  start at boot, and prints the panel address.
#
#  Extra options are passed straight to the installer, for example:
#
#      sudo sh workbuddy-proxy-installer.run --port 8080
#      sudo sh workbuddy-proxy-installer.run --uninstall
#
#  This block is followed by a gzipped tar payload and then the closing line.
# =============================================================================

set -eu

SELF="$0"

# ---- locate the payload ------------------------------------------------------
PAYLOAD_LINE=$(awk '/^__PAYLOAD_BELOW__$/ { print NR + 1; exit }' "$SELF")
[ -n "$PAYLOAD_LINE" ] || { echo "this file is damaged: no payload found" >&2; exit 1; }

WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/workbuddy-installer.XXXXXX")
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT INT TERM

# ---- unpack -----------------------------------------------------------------
tail -n +"$PAYLOAD_LINE" "$SELF" | tar -xzf - -C "$WORKDIR" || {
  echo "this file is damaged: the payload could not be unpacked" >&2
  exit 1
}

[ -f "$WORKDIR/install.sh" ] || { echo "this file is damaged: install.sh is missing" >&2; exit 1; }

# ---- run --------------------------------------------------------------------
# install.sh is a bash script, so the payload is handed to bash explicitly. A
# machine without bash falls back to the plain `sh` attempt and reports clearly.
#
# WB_PACKAGED tells the installer its files came from a temporary directory, so
# the closing hints name this .run file instead of a path that will not exist.
chmod +x "$WORKDIR/install.sh"

export WB_PACKAGED=1
export WB_ORIGIN="$SELF"

if command -v bash >/dev/null 2>&1; then
  exec bash "$WORKDIR/install.sh" "$@"
fi

echo "bash is required but was not found; trying sh anyway" >&2
exec sh "$WORKDIR/install.sh" "$@"

__PAYLOAD_BELOW__
HEADER
  cat "$TMP/payload.tar.gz"
} > "$OUT"

chmod 0755 "$OUT"

SIZE="$(du -h "$OUT" | awk '{print $1}')"
SHA="$(sha256sum "$OUT" | awk '{print $1}')"

printf '\n%s\n' "Built:"
printf '  %s\n' "$OUT"
printf '  version  %s\n' "${VERSION:-unknown}"
printf '  size     %s\n' "$SIZE"
printf '  sha256   %s\n' "$SHA"
printf '\n%s\n' "Install it on any Linux machine with:"
printf '  sudo sh %s\n\n' "$(basename "$OUT")"

# ---------------------------------------------------------------------------
# optional end-to-end test of the built file
# ---------------------------------------------------------------------------

if [ "${1:-}" = "--test" ]; then
  printf '%s\n' "Testing the built file in a throwaway prefix..."

  TESTHOME="$(mktemp -d "${TMPDIR:-/tmp}/wbdist.XXXXXX")"
  mkdir -p "$TESTHOME/.workbuddy-proxy"
  printf '%s\n' '{"version":2,"apiKey":"wbp-disttest","accounts":[],"primaryId":""}' \
    > "$TESTHOME/.workbuddy-proxy/store.json"

  PORT_TO_USE=3499
  HOME="$TESTHOME" sh "$OUT" --prefix "$TESTHOME/opt" --port "$PORT_TO_USE" \
    --node "$(command -v node)" --no-start 2>&1 | tail -18

  echo
  echo "Payload unpacked and installed into $TESTHOME/opt:"
  find "$TESTHOME/opt" -maxdepth 2 -type f | sort | sed 's/^/  /'

  echo
  echo "Starting the installed copy directly to prove the payload is complete..."
  ( cd "$TESTHOME/opt" && HOME="$TESTHOME" PORT="$PORT_TO_USE" node src/index.js > "$TESTHOME/run.log" 2>&1 & echo $! > "$TESTHOME/pid" )
  i=0
  while [ "$i" -lt 40 ]; do
    if curl -fsS "http://127.0.0.1:$PORT_TO_USE/health" >/dev/null 2>&1; then break; fi
    sleep 0.25; i=$((i + 1))
  done
  if curl -fsS "http://127.0.0.1:$PORT_TO_USE/health"; then
    echo
    echo "The installed payload answers correctly."
  else
    echo "The installed payload did not answer:" >&2
    cat "$TESTHOME/run.log" >&2
    kill "$(cat "$TESTHOME/pid")" 2>/dev/null || true
    rm -rf "$TESTHOME"
    exit 1
  fi

  kill "$(cat "$TESTHOME/pid")" 2>/dev/null || true
  rm -rf "$TESTHOME"
  echo
  echo "Build test passed."
fi
