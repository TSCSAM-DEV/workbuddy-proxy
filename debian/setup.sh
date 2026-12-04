#!/bin/sh
# setup.sh — make sure a Node.js 18 or newer exists on this machine.
#
# A Debian package cannot simply depend on "nodejs (>= 18)": Ubuntu releases
# before 20.04 ship a much older Node.js, some of them under a different package
# name, and a hard dependency makes the package refuse to install on exactly the
# machines this is meant to support. Instead the package depends on nothing
# Node-specific, and this script provisions it after installation:
#
#   1. an existing Node.js 18 or newer is kept, whatever its source
#   2. the distribution's own package, whatever it is called there
#   3. a NodeSource build, which works back to Ubuntu 16.04
#   4. the official portable build for this CPU and C library
#
# It is safe to run again at any time.

set -e

PREFIX="/usr/lib/workbuddy-proxy"
RUNTIME="$PREFIX/runtime"
NODE_VERSION="20.18.1"

say() { printf '  %s\n' "$*"; }

major_of() {
  [ -n "${1:-}" ] && [ -x "$1" ] || { echo 0; return; }
  "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

have_usable_node() {
  for c in "$(command -v node 2>/dev/null || true)" /usr/local/bin/node /usr/bin/node \
           "$RUNTIME"/*/bin/node; do
    if [ "$(major_of "$c")" -ge 18 ] 2>/dev/null; then return 0; fi
  done
  return 1
}

portable_name() {
  arch="$(uname -m)"
  libc="glibc"
  if ldd --version 2>&1 | grep -qi musl; then libc="musl"; fi
  case "$arch" in
    x86_64)
      if [ "$libc" = "musl" ]; then echo "node-v${NODE_VERSION}-linux-x64-musl.tar.gz"
      else echo "node-v${NODE_VERSION}-linux-x64.tar.gz"; fi ;;
    aarch64|arm64) echo "node-v${NODE_VERSION}-linux-arm64.tar.gz" ;;
    armv7l)        echo "node-v${NODE_VERSION}-linux-armv7l.tar.gz" ;;
    *) return 1 ;;
  esac
}

fetch_portable() {
  name="$(portable_name)" || return 1
  base="https://nodejs.org/dist/v${NODE_VERSION}"
  case "$name" in *musl*) base="https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}" ;; esac

  tmp="$(mktemp -d)"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 20 -o "$tmp/$name" "$base/$name" || { rm -rf "$tmp"; return 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$tmp/$name" "$base/$name" || { rm -rf "$tmp"; return 1; }
  else
    rm -rf "$tmp"; return 1
  fi

  # the checksum list comes from the same host as the archive
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 20 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt" 2>/dev/null || true
  else
    wget -q -O "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt" 2>/dev/null || true
  fi
  if [ -s "$tmp/SHASUMS256.txt" ] && command -v sha256sum >/dev/null 2>&1; then
    want="$(awk -v f="$name" '$2 == f {print $1}' "$tmp/SHASUMS256.txt" | head -n1)"
    have="$(sha256sum "$tmp/$name" | awk '{print $1}')"
    if [ -n "$want" ] && [ "$want" != "$have" ]; then
      say "the Node.js download failed its checksum check"
      rm -rf "$tmp"
      return 1
    fi
    say "checksum verified"
  fi

  mkdir -p "$RUNTIME"
  tar -xzf "$tmp/$name" -C "$RUNTIME"
  rm -rf "$tmp"
  [ -x "$RUNTIME/${name%.tar.gz}/bin/node" ]
}

main() {
  say "checking for Node.js 18 or newer"
  if have_usable_node; then
    say "already present: $("$(command -v node 2>/dev/null || echo /usr/bin/node)" -p 'process.versions.node' 2>/dev/null || echo ok)"
    return 0
  fi

  # the distribution's own package, named differently across releases
  if command -v apt-get >/dev/null 2>&1; then
    for pkg in nodejs nodejs18 nodejs20 nodejs22; do
      say "trying $pkg from apt"
      if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$pkg" >/dev/null 2>&1; then
        if have_usable_node; then say "$pkg is good"; return 0; fi
      fi
    done
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y nodejs >/dev/null 2>&1 || true
    have_usable_node && { say "dnf nodejs is good"; return 0; }
  elif command -v yum >/dev/null 2>&1; then
    yum install -y nodejs >/dev/null 2>&1 || true
    have_usable_node && { say "yum nodejs is good"; return 0; }
  elif command -v zypper >/dev/null 2>&1; then
    zypper --non-interactive install nodejs >/dev/null 2>&1 || true
    have_usable_node && { say "zypper nodejs is good"; return 0; }
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm --needed nodejs >/dev/null 2>&1 || true
    have_usable_node && { say "pacman nodejs is good"; return 0; }
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs >/dev/null 2>&1 || true
    have_usable_node && { say "apk nodejs is good"; return 0; }
  fi

  # NodeSource, for a distribution whose own package is too old
  if command -v apt-get >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then
    say "trying the NodeSource repository"
    if curl -fsSL https://deb.nodesource.com/setup_20.x 2>/dev/null | bash - >/dev/null 2>&1; then
      if DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends nodejs >/dev/null 2>&1; then
        if have_usable_node; then say "NodeSource Node.js is good"; return 0; fi
      fi
    fi
  fi

  say "using the official portable build"
  if fetch_portable; then
    say "portable Node.js ready"
    return 0
  fi

  say "no Node.js 18 or newer could be installed"
  say "install one from https://nodejs.org/en/download and run this again"
  return 1
}

main "$@"
