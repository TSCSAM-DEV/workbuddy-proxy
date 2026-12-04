#!/bin/sh
# start.sh — find a usable Node.js and hand over to the server.
#
# The package does not hard-code a Node.js path. The one on the machine can be
# replaced, upgraded, or come from a different place on every distribution, and
# a unit that names one exact binary breaks the first time that happens. This
# launcher resolves it at every start, in the order that keeps the machine's own
# installation in charge:
#
#   1. the node on PATH
#   2. a distribution location that is not always on a service's PATH
#   3. the portable build the installer put under runtime/
#   4. the newest Node in a version manager's directory

set -e

HERE="$(cd "$(dirname "$0")" && pwd)"

usable() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  major="$("$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${major:-0}" -ge 18 ] 2>/dev/null
}

find_node() {
  for c in \
    "$(command -v node 2>/dev/null || true)" \
    /usr/local/bin/node \
    /usr/bin/node \
    /opt/node/bin/node \
    "$HERE/runtime"/*/bin/node
  do
    if usable "$c"; then printf '%s' "$c"; return 0; fi
  done

  # a version manager's directory, newest first
  for d in "$HOME"/.nvm/versions/node/*/bin/node /usr/local/n/versions/node/*/bin/node; do
    [ -x "$d" ] || continue
    if usable "$d"; then printf '%s' "$d"; return 0; fi
  done

  return 1
}

NODE="$(find_node)" || {
  echo "workbuddy-proxy: no Node.js 18 or newer was found." >&2
  echo "Install one with your package manager, or run:  workbuddy-proxy-setup" >&2
  exit 1
}

cd "$HERE"
exec "$NODE" src/index.js
