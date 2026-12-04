#!/usr/bin/env bash
# =============================================================================
#  WorkBuddy Proxy — universal installer
#
#  One script, every mainstream Linux distribution, from the oldest releases
#  still in use to the newest. It works out what the machine needs, installs
#  exactly that, puts the proxy in /opt, registers it with whatever init system
#  the machine actually runs, enables it at boot, starts it, and prints the
#  panel address.
#
#  Normal use:
#      sudo ./install.sh
#
#  Options:
#      --port N            listen on N (default 3000, or the first free above it)
#      --prefix DIR        install the code somewhere else
#      --run-user USER     account that owns the tokens (default: sudo caller)
#      --init KIND         auto|systemd|openrc|runit|sysv|none
#      --node PATH         use this Node.js binary
#      --no-start          register the service but do not start it now
#      --dry-run           show every step, change nothing
#      --uninstall         stop the service and remove the installed files
#      --keep-tokens       with --uninstall, leave ~/.workbuddy-proxy alone
#      --help
#
#  Prerequisites are resolved per distribution: a Node.js 18 or newer that is
#  already present, then the distribution's own package manager, and only if
#  neither works, a portable official build matching this CPU and C library.
# =============================================================================

# This script needs bash. When it is started with sh (dash, busybox ash), hand
# it to bash instead of failing on bash-only syntax.
if [ -z "${BASH_VERSION:-}" ]; then
  if command -v bash >/dev/null 2>&1; then
    exec bash "$0" "$@"
  fi
  echo "bash is required to install WorkBuddy Proxy, but it was not found." >&2
  echo "Install bash with your package manager and run this script again." >&2
  exit 1
fi

set -Eeuo pipefail

readonly SELF_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SELF_NAME="$(basename "${BASH_SOURCE[0]}")"
readonly SERVICE_NAME="workbuddy-proxy"
readonly NODE_VERSION="20.18.1"
readonly DEFAULT_PORT=3000
readonly PORT_SCAN=25

PREFIX="/opt/workbuddy-proxy"
PORT=""
RUN_USER=""
RUN_HOME=""
INIT_KIND="auto"
NODE_BIN=""
START_NOW=1
DRY_RUN=0
UNINSTALL=0
KEEP_TOKENS=0
# When install.sh is unpacked from the single-file installer, its directory is
# a temporary one that disappears afterwards. build-installer.sh marks that case
# with WB_PACKAGED so the closing hint can name the .run file instead.
PACKAGED="${WB_PACKAGED:-0}"
WB_ORIGIN="${WB_ORIGIN:-}"
REEXEC=0
SELF_TEST=0
NEED_ROOT=1
SERVICE_STARTED=0

# ---------------------------------------------------------------------------
# output
# ---------------------------------------------------------------------------

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'
  C_BLUE=$'\033[34m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'
else
  C_RESET=""; C_BOLD=""; C_DIM=""; C_BLUE=""; C_GREEN=""; C_YELLOW=""; C_RED=""
fi

STEP=0
step()  { STEP=$((STEP + 1)); printf '\n%s[%d]%s %s%s%s\n' "$C_BLUE" "$STEP" "$C_RESET" "$C_BOLD" "$*" "$C_RESET"; }
info()  { printf '    %s\n' "$*"; }
plain() { printf '    %s\n' "$*"; }
good()  { printf '    %s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '    %s%s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }
fail()  { printf '\n%sInstallation stopped.%s\n%s\n\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '    %s$ %s%s\n' "$C_DIM" "$*" "$C_RESET"
    return 0
  fi
  "$@"
}

# ---------------------------------------------------------------------------
# arguments
# ---------------------------------------------------------------------------

usage() {
  cat <<'TEXT'

  WorkBuddy Proxy installer

  One script, every mainstream Linux distribution, from the oldest releases
  still in use to the newest. It works out what the machine needs, installs
  exactly that, puts the proxy in /opt, registers it with whatever init system
  the machine actually runs, enables it at boot, starts it, and prints the
  panel address.

  Normal use:
      sudo ./install.sh

  Options:
      --port N            listen on N (default 3000, or the first free above it)
      --prefix DIR        install the code somewhere else
      --run-user USER     account that owns the tokens (default: sudo caller)
      --init KIND         auto|systemd|openrc|runit|sysv|none
      --node PATH         use this Node.js binary
      --no-start          register the service but do not start it now
      --dry-run           show every step, change nothing
      --uninstall         stop the service and remove the installed files
      --keep-tokens       with --uninstall, leave ~/.workbuddy-proxy alone
      --self-test         check the installer's own logic and exit
      --help

  Prerequisites are resolved per distribution: a Node.js 18 or newer that is
  already present, then the distribution's own package manager, and only if
  neither works, a portable official build matching this CPU and C library.

TEXT
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --port)        PORT="${2:-}"; shift 2 ;;
    --port=*)      PORT="${1#*=}"; shift ;;
    --prefix)      PREFIX="${2:-}"; shift 2 ;;
    --prefix=*)    PREFIX="${1#*=}"; shift ;;
    --run-user)    RUN_USER="${2:-}"; shift 2 ;;
    --run-user=*)  RUN_USER="${1#*=}"; shift ;;
    --init)        INIT_KIND="${2:-}"; shift 2 ;;
    --init=*)      INIT_KIND="${1#*=}"; shift ;;
    --node)        NODE_BIN="${2:-}"; shift 2 ;;
    --node=*)      NODE_BIN="${1#*=}"; shift ;;
    --no-start)    START_NOW=0; shift ;;
    --dry-run)     DRY_RUN=1; shift ;;
    --uninstall)   UNINSTALL=1; shift ;;
    --keep-tokens) KEEP_TOKENS=1; shift ;;
    --self-test)   SELF_TEST=1; shift ;;
    --_reexec)     REEXEC=1; shift ;;
    --help|-h)     usage ;;
    *)             fail "unknown option: $1 (try --help)" ;;
  esac
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) fail "--port needs a number, got: $PORT" ;;
  esac
  if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then fail "--port must be between 1 and 65535"; fi
fi

# ---------------------------------------------------------------------------
# machine detection
# ---------------------------------------------------------------------------

DISTRO_ID=""; DISTRO_NAME=""; DISTRO_VERSION=""
detect_os() {
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    DISTRO_ID="${ID:-unknown}"
    DISTRO_NAME="${PRETTY_NAME:-${NAME:-unknown}}"
    DISTRO_VERSION="${VERSION_ID:-}"
  elif [ -r /etc/lsb-release ]; then
    # shellcheck disable=SC1091
    . /etc/lsb-release
    DISTRO_ID="${DISTRIB_ID:-unknown}"
    DISTRO_NAME="$DISTRO_ID ${DISTRIB_RELEASE:-}"
    DISTRO_VERSION="${DISTRIB_RELEASE:-}"
  elif [ -r /etc/redhat-release ]; then
    DISTRO_ID="rhel"; DISTRO_NAME="$(cat /etc/redhat-release)"
    DISTRO_VERSION="$(sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p' /etc/redhat-release)"
  elif [ -r /etc/debian_version ]; then
    DISTRO_ID="debian"; DISTRO_NAME="Debian $(cat /etc/debian_version)"
    DISTRO_VERSION="$(cut -d. -f1 /etc/debian_version)"
  else
    DISTRO_ID="unknown"; DISTRO_NAME="$(uname -s) $(uname -r)"
  fi
  DISTRO_ID="$(printf '%s' "$DISTRO_ID" | tr '[:upper:]' '[:lower:]')"
}

ARCH=""
detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64)     ARCH="x64" ;;
    aarch64|arm64)    ARCH="arm64" ;;
    armv7l|armv8l)    ARCH="armv7l" ;;
    armv6l)           ARCH="armv6l" ;;
    i386|i486|i586|i686|x86) ARCH="x86" ;;
    ppc64le)          ARCH="ppc64le" ;;
    s390x)            ARCH="s390x" ;;
    riscv64)          ARCH="riscv64" ;;
    *)                ARCH="$(uname -m)" ;;
  esac
}

LIBC="glibc"; LIBC_VERSION="0"
detect_libc() {
  if ldd --version 2>&1 | head -n1 | grep -qi musl; then
    LIBC="musl"; LIBC_VERSION="0"; return
  fi
  local v=""
  if command -v getconf >/dev/null 2>&1; then
    v="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')" || v=""
  fi
  if [ -z "$v" ] && ldd --version 2>&1 | head -n1 | grep -qi 'glibc\|gnu libc'; then
    v="$(ldd --version 2>&1 | head -n1 | grep -o '[0-9][0-9]*\.[0-9][0-9]*' | tail -n1)"
  fi
  LIBC="glibc"; LIBC_VERSION="${v:-0}"
}

# glibc_older_than 2.28  -> true when the C library predates that version
glibc_older_than() {
  [ "$LIBC" = "glibc" ] || return 1
  [ "$LIBC_VERSION" = "0" ] && return 1
  local want_major="${1%%.*}" want_minor="${1#*.}"
  local have_major="${LIBC_VERSION%%.*}" have_minor="${LIBC_VERSION#*.}"
  have_minor="${have_minor%%.*}"
  [ "${have_major:-0}" -lt "${want_major:-0}" ] && return 0
  [ "${have_major:-0}" -eq "${want_major:-0}" ] && [ "${have_minor:-0}" -lt "${want_minor:-0}" ] && return 0
  return 1
}

PM=""
detect_pm() {
  for candidate in apt-get dnf yum zypper pacman apk xbps-install eopkg emerge; do
    if command -v "$candidate" >/dev/null 2>&1; then PM="$candidate"; return; fi
  done
  PM=""
}

INIT=""
detect_init() {
  if [ "$INIT_KIND" != "auto" ]; then INIT="$INIT_KIND"; return; fi
  if [ -d /run/systemd/system ]; then INIT="systemd"; return; fi
  if command -v systemctl >/dev/null 2>&1 && [ "$(ps -p 1 -o comm= 2>/dev/null)" = "systemd" ]; then
    INIT="systemd"; return
  fi
  if command -v rc-service >/dev/null 2>&1 && [ -d /etc/runlevels ]; then INIT="openrc"; return; fi
  if command -v sv >/dev/null 2>&1 && { [ -d /etc/runit ] || [ -d /etc/sv ]; }; then INIT="runit"; return; fi
  if [ -d /etc/init.d ]; then INIT="sysv"; return; fi
  INIT="none"
}

# ---------------------------------------------------------------------------
# privilege
# ---------------------------------------------------------------------------

SUDO=""
if [ "$(id -u)" -eq 0 ]; then
  :
elif command -v sudo >/dev/null 2>&1; then
  if sudo -n true 2>/dev/null; then
    SUDO="sudo"
  elif [ -t 0 ]; then
    sudo -v && SUDO="sudo"
  fi
fi

# can_write creates the missing parents of a path if needed, then reports
# whether the current user may write there. It never changes permissions.
can_write() {
  local target="$1" probe="$1"
  while [ ! -e "$probe" ] && [ "$probe" != "/" ]; do probe="$(dirname "$probe")"; done
  [ -w "$probe" ]
}

# as_root runs a command directly when this user can already do the work, and
# elevates only when the target really needs it.
as_root() {
  if [ "$(id -u)" -eq 0 ] || [ "$NEED_ROOT" = 0 ]; then
    run "$@"
    return
  fi
  if [ -n "$SUDO" ]; then
    if [ "$DRY_RUN" = 1 ]; then
      printf '    %s$ sudo %s%s\n' "$C_DIM" "$*" "$C_RESET"
    else
      sudo "$@"
    fi
    return
  fi
  fail "root is required for this step and sudo is not available: $*"
}

# ---------------------------------------------------------------------------
# packages
# ---------------------------------------------------------------------------

pkg_install() {
  [ -n "$PM" ] || return 1
  case "$PM" in
    apt-get)
      as_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
      as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@"
      ;;
    dnf)          as_root dnf install -y "$@" ;;
    yum)          as_root yum install -y "$@" ;;
    zypper)       as_root zypper --non-interactive install "$@" ;;
    pacman)       as_root pacman -Sy --noconfirm --needed "$@" ;;
    apk)          as_root apk add --no-cache "$@" ;;
    xbps-install) as_root xbps-install -Sy "$@" ;;
    eopkg)        as_root eopkg install -y "$@" ;;
    emerge)       as_root emerge --noreplace --quiet "$@" ;;
    *)            return 1 ;;
  esac
}

ensure_download_tools() {
  local need=0
  command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1 || need=1
  command -v tar  >/dev/null 2>&1 || need=1
  if [ "$need" = 1 ]; then
    [ -n "$PM" ] || fail "this machine has neither curl nor wget and no package manager to install them"
    info "installing download tools with $PM"
    pkg_install curl tar ca-certificates >/dev/null 2>&1 \
      || pkg_install curl tar >/dev/null 2>&1 \
      || pkg_install wget tar >/dev/null 2>&1 || true
  fi
  if [ ! -d /etc/ssl/certs ] && [ ! -f /etc/pki/tls/certs/ca-bundle.crt ] && [ -n "$PM" ]; then
    info "installing a certificate bundle"
    pkg_install ca-certificates >/dev/null 2>&1 || true
    command -v update-ca-certificates >/dev/null 2>&1 && { as_root update-ca-certificates >/dev/null 2>&1 || true; }
    command -v update-ca-trust >/dev/null 2>&1 && { as_root update-ca-trust >/dev/null 2>&1 || true; }
  fi
}

fetch() {
  local url="$1" out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 20 -o "$out" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$out" "$url"
  else
    return 1
  fi
}

# ---------------------------------------------------------------------------
# node
# ---------------------------------------------------------------------------

node_ok() {
  local p="${1:-}"
  [ -n "$p" ] && [ -x "$p" ] || return 1
  local major
  major="$("$p" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "${major:-0}" -ge 18 ] 2>/dev/null
}

# portable_url prints the official build that fits this CPU and C library.
# Node.js 18 and newer link against glibc 2.17, so that is the oldest C library
# that can run them at all.
portable_url() {
  local base="https://nodejs.org/dist/v${NODE_VERSION}"
  local uno="https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}"
  local name=""

  case "$ARCH" in
    x64)
      if [ "$LIBC" = "musl" ]; then
        base="$uno"; name="node-v${NODE_VERSION}-linux-x64-musl.tar.gz"
      elif glibc_older_than 2.17; then
        return 1   # no Node.js 18+ build exists for this C library
      elif glibc_older_than 2.28; then
        base="$uno"; name="node-v${NODE_VERSION}-linux-x64-glibc-217.tar.gz"
      else
        name="node-v${NODE_VERSION}-linux-x64.tar.gz"
      fi
      ;;
    arm64)
      [ "$LIBC" = "musl" ] && return 1      # Alpine ships its own nodejs
      glibc_older_than 2.28 && return 1     # no upstream build for this pair
      name="node-v${NODE_VERSION}-linux-arm64.tar.gz"
      ;;
    armv7l)
      glibc_older_than 2.17 && return 1
      name="node-v${NODE_VERSION}-linux-armv7l.tar.gz"
      ;;
    armv6l)  base="$uno"; name="node-v${NODE_VERSION}-linux-armv6l.tar.gz" ;;
    x86)     base="$uno"; name="node-v${NODE_VERSION}-linux-x86.tar.gz" ;;
    ppc64le) name="node-v${NODE_VERSION}-linux-ppc64le.tar.gz" ;;
    s390x)   name="node-v${NODE_VERSION}-linux-s390x.tar.gz" ;;
    riscv64) base="$uno"; name="node-v${NODE_VERSION}-linux-riscv64.tar.gz" ;;
    *)       return 1 ;;
  esac

  printf '%s/%s' "$base" "$name"
}

install_node_portable() {
  local url
  url="$(portable_url)" || return 1
  [ -n "$url" ] || return 1

  local file="${url##*/}"
  local tmp
  tmp="$(mktemp -d)"

  info "fetching $file"
  if ! fetch "$url" "$tmp/$file"; then
    warn "could not download $url"
    rm -rf "$tmp"
    return 1
  fi

  if fetch "${url%/*}/SHASUMS256.txt" "$tmp/SHASUMS256.txt" 2>/dev/null && command -v sha256sum >/dev/null 2>&1; then
    local want have
    want="$(awk -v f="$file" '$2 == f {print $1}' "$tmp/SHASUMS256.txt" | head -n1)"
    if [ -n "$want" ]; then
      have="$(sha256sum "$tmp/$file" | awk '{print $1}')"
      if [ "$want" != "$have" ]; then
        rm -rf "$tmp"
        fail "the Node.js download failed its checksum check"
      fi
      info "checksum verified"
    fi
  fi

  if [ "$DRY_RUN" = 1 ]; then
    info "would unpack $file into $PREFIX/runtime"
    rm -rf "$tmp"
    NODE_BIN="$PREFIX/runtime/${file%.tar.gz}/bin/node"
    return 0
  fi

  as_root mkdir -p "$PREFIX/runtime"
  as_root tar -xzf "$tmp/$file" -C "$PREFIX/runtime"
  rm -rf "$tmp"
  NODE_BIN="$PREFIX/runtime/${file%.tar.gz}/bin/node"
  [ -x "$NODE_BIN" ]
}

ensure_node() {
  if [ -n "$NODE_BIN" ]; then
    node_ok "$NODE_BIN" || fail "the Node.js given with --node is missing or older than 18: $NODE_BIN"
    info "using the Node.js from the command line"
    info "$NODE_BIN"
    return
  fi

  local found=""
  found="$(command -v node 2>/dev/null || true)"
  if node_ok "$found"; then
    info "Node.js already present: $("$found" -p 'process.versions.node')"
    NODE_BIN="$found"
    return
  fi

  if [ -n "$PM" ] && [ "$DRY_RUN" = 0 ]; then
    info "asking $PM for nodejs"
    pkg_install nodejs >/dev/null 2>&1 || true
    found="$(command -v node 2>/dev/null || true)"
    if node_ok "$found"; then
      info "installed Node.js $("$found" -p 'process.versions.node') with $PM"
      NODE_BIN="$found"
      return
    fi
    warn "the distribution's own nodejs is missing or older than 18"
  fi

  info "using a portable Node.js ${NODE_VERSION}"
  if install_node_portable; then
    good "portable Node.js ready"
    info "$NODE_BIN"
    return
  fi

  fail "no Node.js 18 or newer could be obtained on this machine.
Install one of these and run the installer again:
  a distribution package named nodejs, version 18 or newer
  a build from https://nodejs.org/en/download
  then point the installer at it with --node /path/to/node"
}

# ---------------------------------------------------------------------------
# port
# ---------------------------------------------------------------------------

port_free() {
  [ -n "$NODE_BIN" ] || return 1
  "$NODE_BIN" -e '
    const s = require("net").createServer();
    s.once("error", () => process.exit(1));
    s.once("listening", () => s.close(() => process.exit(0)));
    s.listen(Number(process.argv[1]), "127.0.0.1");
  ' "$1" >/dev/null 2>&1
}

# port_owner prints the pid listening on a TCP port, using only what every
# Linux has: /proc/net/tcp and the process file descriptors.
port_owner() {
  [ -n "$NODE_BIN" ] || return 1
  "$NODE_BIN" -e '
    const fs = require("fs");
    const port = Number(process.argv[1]);
    const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
    const inodes = new Set();
    for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let text = "";
      try { text = fs.readFileSync(f, "utf8"); } catch { continue; }
      for (const line of text.split("\n").slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const local = cols[1] || "";
        if (local.split(":").pop() !== hexPort) continue;
        if (cols[3] !== "0A") continue;
        inodes.add(cols[9]);
      }
    }
    if (!inodes.size) process.exit(1);
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      let fds = [];
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let link = "";
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        const m = /^socket:\[(\d+)\]$/.exec(link);
        if (m && inodes.has(m[1])) { console.log(pid); process.exit(0); }
      }
    }
    process.exit(1);
  ' "$1" 2>/dev/null
}

# our_proxy_answers reports whether a WorkBuddy proxy of ours holds this port.
our_proxy_answers() {
  local port="$1" body=""
  if command -v curl >/dev/null 2>&1; then
    body="$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/health" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    body="$(wget -q -T 3 -O - "http://127.0.0.1:${port}/health" 2>/dev/null || true)"
  fi
  case "$body" in
    *workbuddy-proxy*) return 0 ;;
    *) return 1 ;;
  esac
}

TAKEOVER_PID=""
choose_port() {
  if [ -n "$PORT" ]; then
    if ! port_free "$PORT"; then
      if our_proxy_answers "$PORT"; then
        TAKEOVER_PID="$(port_owner "$PORT" || true)"
        info "port $PORT is already served by a WorkBuddy proxy"
        if [ -n "$TAKEOVER_PID" ]; then
          info "the installed service will take over from process $TAKEOVER_PID"
        fi
      else
        warn "port $PORT is in use by something else"
      fi
    fi
    return
  fi

  local p="$DEFAULT_PORT" last=$((DEFAULT_PORT + PORT_SCAN))
  while [ "$p" -le "$last" ]; do
    if port_free "$p"; then PORT="$p"; return; fi
    if our_proxy_answers "$p"; then
      PORT="$p"
      TAKEOVER_PID="$(port_owner "$p" || true)"
      info "port $p is already served by a WorkBuddy proxy"
      if [ -n "$TAKEOVER_PID" ]; then
        info "the installed service will take over from process $TAKEOVER_PID"
      fi
      return
    fi
    p=$((p + 1))
  done
  fail "no free port between $DEFAULT_PORT and $last; choose one with --port"
}

# release_port stops an older instance of this same proxy so the service can
# bind the port it is configured for.
release_port() {
  [ -n "$TAKEOVER_PID" ] || return 0
  [ "$DRY_RUN" = 1 ] && { info "would stop the older instance $TAKEOVER_PID"; return 0; }
  info "stopping the older instance $TAKEOVER_PID"
  kill "$TAKEOVER_PID" 2>/dev/null || true
  local i=0
  while [ "$i" -lt 20 ]; do
    port_free "$PORT" && return 0
    sleep 0.25; i=$((i + 1))
  done
  kill -9 "$TAKEOVER_PID" 2>/dev/null || true
  sleep 0.5
}

# ---------------------------------------------------------------------------
# service
# ---------------------------------------------------------------------------

render_unit() {
  local mode="$1" src="$SELF_PATH/${SERVICE_NAME}.service"
  [ -r "$src" ] || fail "the service template is missing: $src"
  local wanted="multi-user.target"
  [ "$mode" = "user" ] && wanted="default.target"
  while IFS= read -r line || [ -n "$line" ]; do
    # a comment line is copied as written; substitution only touches the body
    case "$line" in
      \#*) printf '%s\n' "$line"; continue ;;
    esac
    line="${line//@PREFIX@/$PREFIX}"
    line="${line//@NODE@/$NODE_BIN}"
    line="${line//@USER@/$RUN_USER}"
    line="${line//@HOME@/$RUN_HOME}"
    line="${line//@PORT@/$PORT}"
    line="${line//@HOST@/127.0.0.1}"
    line="${line//@WANTED@/$wanted}"
    if [ "$mode" = "user" ]; then
      case "$line" in
        User=*|Environment=HOME=*) continue ;;
      esac
    fi
    printf '%s\n' "$line"
  done < "$src"
}

install_systemd_unit() {
  if [ "$NEED_ROOT" = 0 ] && [ "$(id -u)" -ne 0 ]; then
    local udir="$RUN_HOME/.config/systemd/user"
    run mkdir -p "$udir"
    if [ "$DRY_RUN" = 0 ]; then
      render_unit user > "$udir/${SERVICE_NAME}.service"
    fi

    # systemd's user manager reads its own HOME, which is not always the HOME
    # this script was started with (sudo, su, a container). Say so plainly
    # instead of leaving a unit that nothing will ever load.
    if [ "$DRY_RUN" = 0 ] && ! systemctl --user cat "${SERVICE_NAME}.service" >/dev/null 2>&1; then
      warn "the unit was written to $udir"
      warn "but the running user manager does not read that directory"
      warn "copy it where systemd looks, then enable it:"
      plain "systemctl --user daemon-reload"
      plain "systemctl --user enable --now ${SERVICE_NAME}.service"
      return
    fi

    run systemctl --user daemon-reload
    if ! run systemctl --user enable "${SERVICE_NAME}.service"; then
      warn "systemd could not enable the unit; enable it by hand with:"
      plain "systemctl --user enable --now ${SERVICE_NAME}.service"
      return
    fi
    [ "$START_NOW" = 1 ] && { run systemctl --user restart "${SERVICE_NAME}.service" || warn "the unit did not start; check: ${SERVICE_NAME} logs"; }
    if command -v loginctl >/dev/null 2>&1; then
      loginctl enable-linger "$RUN_USER" >/dev/null 2>&1 \
        || warn "could not enable linger; the proxy starts when this user logs in"
    fi
    info "installed as a user service in $udir"
    return
  fi

  local unit_path="/etc/systemd/system/${SERVICE_NAME}.service"
  if [ "$DRY_RUN" = 1 ]; then
    info "would write $unit_path"
    render_unit system | sed 's/^/      /'
  else
    local tmp
    tmp="$(mktemp)"
    render_unit system > "$tmp"
    as_root install -m 0644 "$tmp" "$unit_path"
    rm -f "$tmp"
    info "wrote $unit_path"
  fi

  run as_root systemctl daemon-reload
  if ! run as_root systemctl enable "${SERVICE_NAME}.service"; then
    warn "systemd could not enable the unit; enable it by hand with:"
    plain "systemctl enable --now ${SERVICE_NAME}.service"
    return
  fi
  if [ "$START_NOW" = 1 ]; then
    run as_root systemctl restart "${SERVICE_NAME}.service" \
      || warn "the unit did not start; check: ${SERVICE_NAME} logs"
  fi
  good "enabled at boot"
}

install_openrc() {
  local path="/etc/init.d/${SERVICE_NAME}"
  if [ "$DRY_RUN" = 1 ]; then
    info "would write $path and add it to the default runlevel"
    return
  fi
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<EOF
#!/sbin/openrc-run
name="${SERVICE_NAME}"
description="WorkBuddy AI local proxy"
command="${NODE_BIN}"
command_args="src/index.js"
command_user="${RUN_USER}"
directory="${PREFIX}"
supervisor="supervise-daemon"
respawn_delay=3
respawn_max=0
output_log="/var/log/${SERVICE_NAME}.log"
error_log="/var/log/${SERVICE_NAME}.log"
export HOME="${RUN_HOME}"
export PORT="${PORT}"
export HOST="127.0.0.1"

depend() {
  need net
  after firewall
}
EOF
  as_root install -m 0755 "$tmp" "$path"
  rm -f "$tmp"
  run as_root rc-update add "$SERVICE_NAME" default
  [ "$START_NOW" = 1 ] && run as_root rc-service "$SERVICE_NAME" restart
  info "installed as an OpenRC service at $path"
}

install_runit() {
  local dir="/etc/sv/${SERVICE_NAME}"
  if [ "$DRY_RUN" = 1 ]; then
    info "would write $dir/run and link it into /var/service"
    return
  fi
  as_root mkdir -p "$dir"
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<EOF
#!/bin/sh
export HOME="${RUN_HOME}"
export PORT="${PORT}"
export HOST="127.0.0.1"
cd "${PREFIX}" || exit 1
exec chpst -u "${RUN_USER}" "${NODE_BIN}" src/index.js 2>&1
EOF
  as_root install -m 0755 "$tmp" "$dir/run"
  rm -f "$tmp"
  if [ -d /var/service ]; then
    run as_root ln -sfn "$dir" "/var/service/${SERVICE_NAME}"
  elif [ -d /service ]; then
    run as_root ln -sfn "$dir" "/service/${SERVICE_NAME}"
  fi
  [ "$START_NOW" = 1 ] && run as_root sv restart "$SERVICE_NAME"
  info "installed as a runit service at $dir"
}

install_sysv() {
  local path="/etc/init.d/${SERVICE_NAME}"
  if [ "$DRY_RUN" = 1 ]; then
    info "would write $path and register it with the boot sequence"
    return
  fi
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<EOF
#!/bin/sh
### BEGIN INIT INFO
# Provides:          ${SERVICE_NAME}
# Required-Start:    \$network \$remote_fs
# Required-Stop:     \$network \$remote_fs
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: WorkBuddy AI local proxy
### END INIT INFO
DAEMON="${NODE_BIN}"
DAEMON_ARGS="src/index.js"
DIR="${PREFIX}"
PIDFILE="/run/${SERVICE_NAME}.pid"
export HOME="${RUN_HOME}"
export PORT="${PORT}"
export HOST="127.0.0.1"

start() {
  if [ -f "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; then return 0; fi
  cd "\$DIR" || exit 1
  su -s /bin/sh -c "cd '\$DIR' && exec '\$DAEMON' \$DAEMON_ARGS" "${RUN_USER}" >"/var/log/${SERVICE_NAME}.log" 2>&1 &
  echo \$! > "\$PIDFILE"
}
stop() {
  if [ -f "\$PIDFILE" ]; then
    kill "\$(cat "\$PIDFILE")" 2>/dev/null || true
    rm -f "\$PIDFILE"
  fi
}
case "\$1" in
  start) start ;;
  stop) stop ;;
  restart|force-reload) stop; sleep 1; start ;;
  status) if [ -f "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; then echo running; else echo stopped; fi ;;
  *) echo "usage: \$0 {start|stop|restart|status}"; exit 2 ;;
esac
EOF
  as_root install -m 0755 "$tmp" "$path"
  rm -f "$tmp"
  if command -v update-rc.d >/dev/null 2>&1; then
    run as_root update-rc.d "$SERVICE_NAME" defaults
  elif command -v chkconfig >/dev/null 2>&1; then
    run as_root chkconfig --add "$SERVICE_NAME"
    run as_root chkconfig "$SERVICE_NAME" on
  elif command -v insserv >/dev/null 2>&1; then
    run as_root insserv "$SERVICE_NAME"
  fi
  [ "$START_NOW" = 1 ] && run as_root "$path" restart
  info "installed as a SysV service at $path"
}

install_service() {
  case "$INIT" in
    systemd) install_systemd_unit ;;
    openrc)  install_openrc ;;
    runit)   install_runit ;;
    sysv)    install_sysv ;;
    none)    warn "no supported init system was found; start it by hand with: $NODE_BIN $PREFIX/src/index.js" ;;
    *)       fail "unknown --init value: $INIT" ;;
  esac
}

stop_existing() {
  case "$INIT" in
    systemd)
      if [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ] || [ -f "/lib/systemd/system/${SERVICE_NAME}.service" ]; then
        as_root systemctl stop "${SERVICE_NAME}.service" 2>/dev/null || true
      fi
      if [ -f "$RUN_HOME/.config/systemd/user/${SERVICE_NAME}.service" ]; then
        systemctl --user stop "${SERVICE_NAME}.service" >/dev/null 2>&1 || true
      fi
      ;;
    openrc) [ -x "/etc/init.d/${SERVICE_NAME}" ] && { as_root rc-service "$SERVICE_NAME" stop 2>/dev/null || true; } ;;
    runit)  command -v sv >/dev/null 2>&1 && { as_root sv stop "$SERVICE_NAME" 2>/dev/null || true; } ;;
    sysv)   [ -x "/etc/init.d/${SERVICE_NAME}" ] && { as_root "/etc/init.d/${SERVICE_NAME}" stop 2>/dev/null || true; } ;;
  esac
}

# ---------------------------------------------------------------------------
# helper command
# ---------------------------------------------------------------------------

install_helper() {
  local target="/usr/local/bin/${SERVICE_NAME}"
  if [ "$NEED_ROOT" = 0 ] && [ "$(id -u)" -ne 0 ]; then
    target="$HOME/.local/bin/${SERVICE_NAME}"
    info "no root, so the helper goes to a per-user directory"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    info "would write $target"
    return
  fi
  mkdir -p "$(dirname "$target")" 2>/dev/null || true
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<EOF
#!/bin/sh
# Installed by the WorkBuddy proxy installer.
PORT="\${PORT:-$PORT}"
URL="http://127.0.0.1:\$PORT"
STORE="$RUN_HOME/.workbuddy-proxy/store.json"
NODE_PATH_DEFAULT="$NODE_BIN"

key() {
  [ -r "\$STORE" ] && sed -n 's/.*"apiKey"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "\$STORE" | head -n1
}

has_systemd_unit() {
  [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]
}

has_user_unit() {
  [ -f "$RUN_HOME/.config/systemd/user/${SERVICE_NAME}.service" ]
}

sc() {
  if has_systemd_unit; then
    systemctl "\$@"
  else
    systemctl --user "\$@"
  fi
}

case "\$1" in
  panel|url)
    echo "\$URL/"
    ;;
  key)
    key
    ;;
  status)
    if has_systemd_unit || has_user_unit; then
      sc status ${SERVICE_NAME} --no-pager
    elif command -v curl >/dev/null 2>&1; then
      curl -s "\$URL/health" || echo "not answering on \$URL"
    else
      echo "check the service with your init system"
    fi
    ;;
  logs)
    if has_systemd_unit && command -v journalctl >/dev/null 2>&1; then
      journalctl -u ${SERVICE_NAME} -n 60 --no-pager
    elif has_user_unit && command -v journalctl >/dev/null 2>&1; then
      journalctl --user -u ${SERVICE_NAME} -n 60 --no-pager
    else
      tail -n 60 "/var/log/${SERVICE_NAME}.log" 2>/dev/null || echo "no log file"
    fi
    ;;
  start|stop|restart)
    if has_systemd_unit || has_user_unit; then
      sc "\$1" ${SERVICE_NAME}
    elif command -v rc-service >/dev/null 2>&1; then
      rc-service ${SERVICE_NAME} "\$1"
    elif command -v sv >/dev/null 2>&1; then
      sv "\$1" ${SERVICE_NAME}
    else
      /etc/init.d/${SERVICE_NAME} "\$1"
    fi
    ;;
  accounts)
    NODE_NOW="\$(command -v node 2>/dev/null || echo "\$NODE_PATH_DEFAULT")"
    cd "$PREFIX" && "\$NODE_NOW" src/index.js --accounts
    ;;
  *)
    echo "usage: ${SERVICE_NAME} {panel|key|status|logs|start|stop|restart|accounts}"
    echo
    echo "  panel     the address of the web panel"
    echo "  key       the API key your other apps use"
    echo "  status    whether the service is running"
    echo "  logs      the most recent output"
    echo "  accounts  which accounts are in the pool"
    ;;
esac
EOF
  if [ "$NEED_ROOT" = 1 ]; then
    as_root install -m 0755 "$tmp" "$target"
  else
    install -m 0755 "$tmp" "$target"
  fi
  rm -f "$tmp"
  case ":$PATH:" in
    *":$(dirname "$target"):"*) : ;;
    *) warn "$(dirname "$target") is not on PATH; run it as $(dirname "$target")/${SERVICE_NAME}" ;;
  esac
  info "helper command installed: ${SERVICE_NAME} panel"
}

# ---------------------------------------------------------------------------
# uninstall
# ---------------------------------------------------------------------------

do_uninstall() {
  step "Stopping the service"
  stop_existing
  good "service stopped"

  step "Removing the service registration"
  case "$INIT" in
    systemd)
      as_root systemctl disable "${SERVICE_NAME}.service" 2>/dev/null || true
      as_root rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
      as_root systemctl daemon-reload 2>/dev/null || true
      as_root systemctl reset-failed "${SERVICE_NAME}.service" 2>/dev/null || true
      if [ -f "$RUN_HOME/.config/systemd/user/${SERVICE_NAME}.service" ]; then
        systemctl --user disable "${SERVICE_NAME}.service" >/dev/null 2>&1 || true
        rm -f "$RUN_HOME/.config/systemd/user/${SERVICE_NAME}.service" 2>/dev/null || true
        systemctl --user daemon-reload >/dev/null 2>&1 || true
      fi
      ;;
    openrc)
      as_root rc-update del "$SERVICE_NAME" default 2>/dev/null || true
      as_root rm -f "/etc/init.d/${SERVICE_NAME}"
      ;;
    runit)
      as_root rm -f "/var/service/${SERVICE_NAME}" "/service/${SERVICE_NAME}"
      as_root rm -f "/etc/sv/${SERVICE_NAME}/run"
      as_root rmdir "/etc/sv/${SERVICE_NAME}" 2>/dev/null || true
      ;;
    sysv)
      command -v update-rc.d >/dev/null 2>&1 && { as_root update-rc.d -f "$SERVICE_NAME" remove 2>/dev/null || true; }
      command -v chkconfig >/dev/null 2>&1 && { as_root chkconfig --del "$SERVICE_NAME" 2>/dev/null || true; }
      as_root rm -f "/etc/init.d/${SERVICE_NAME}"
      ;;
  esac
  good "service removed"

  step "Removing installed files"
  as_root rm -rf "$PREFIX"
  as_root rm -f "/usr/local/bin/${SERVICE_NAME}"
  rm -f "$RUN_HOME/.local/bin/${SERVICE_NAME}" 2>/dev/null || true
  good "$PREFIX removed"

  if [ "$KEEP_TOKENS" = 1 ]; then
    info "tokens kept in $RUN_HOME/.workbuddy-proxy"
  elif [ -d "$RUN_HOME/.workbuddy-proxy" ]; then
    rm -rf "$RUN_HOME/.workbuddy-proxy"
    info "tokens removed from $RUN_HOME/.workbuddy-proxy"
  fi

  printf '\n%sWorkBuddy Proxy has been removed.%s\n\n' "$C_GREEN" "$C_RESET"
  exit 0
}

# ---------------------------------------------------------------------------
# self test — no root, no network, no changes to the machine
# ---------------------------------------------------------------------------

self_test() {
  local fails=0
  t() { # t <label> <expected> <actual>
    if [ "$2" = "$3" ]; then printf '  ok   %s\n' "$1"
    else printf '  FAIL %s (expected %s, got %s)\n' "$1" "$2" "$3"; fails=$((fails + 1)); fi
  }

  printf '\nSelf test\n\n'

  # C library comparison
  LIBC="glibc"
  for pair in "2.17:2.28:0" "2.27:2.28:0" "2.28:2.28:1" "2.31:2.28:1" "2.39:2.28:1" "0:2.28:1"; do
    LIBC_VERSION="${pair%%:*}"; rest="${pair#*:}"; want="${rest%%:*}"; expect="${rest##*:}"
    if glibc_older_than "$want"; then got=0; else got=1; fi
    t "glibc $LIBC_VERSION older than $want -> $expect" "$expect" "$got"
  done

  # CPU and libc to download url
  LIBC="musl"; ARCH="x64"
  t "x64 musl" "https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64-musl.tar.gz" "$(portable_url)"
  LIBC="glibc"; LIBC_VERSION="2.17"; ARCH="x64"
  t "x64 glibc 2.17" "https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64-glibc-217.tar.gz" "$(portable_url)"
  LIBC="glibc"; LIBC_VERSION="2.39"; ARCH="x64"
  t "x64 glibc 2.39" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" "$(portable_url)"
  LIBC="glibc"; LIBC_VERSION="2.39"; ARCH="arm64"
  t "arm64 glibc 2.39" "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.gz" "$(portable_url)"
  LIBC="glibc"; LIBC_VERSION="2.17"; ARCH="arm64"
  if portable_url >/dev/null 2>&1; then t "arm64 glibc 2.17 has no build" "no" "yes"
  else t "arm64 glibc 2.17 has no build" "no" "no"; fi
  LIBC="glibc"; LIBC_VERSION="2.31"; ARCH="riscv64"
  t "riscv64" "https://unofficial-builds.nodejs.org/download/release/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-riscv64.tar.gz" "$(portable_url)"
  LIBC="glibc"; LIBC_VERSION="2.12"; ARCH="x64"
  if portable_url >/dev/null 2>&1; then t "glibc 2.12 has no Node.js 18+" "no" "yes"
  else t "glibc 2.12 has no Node.js 18+" "no" "no"; fi

  # unit rendering
  PREFIX="/opt/workbuddy-proxy"; NODE_BIN="/usr/bin/node"
  RUN_USER="tester"; RUN_HOME="/home/tester"; PORT="3000"
  local rendered
  rendered="$(render_unit system)"
  case "$rendered" in
    *"ExecStart=/usr/bin/node src/index.js"*) t "unit runs the chosen node" "yes" "yes" ;;
    *) t "unit runs the chosen node" "yes" "no" ;;
  esac
  case "$rendered" in
    *"User=tester"*) t "system unit sets the user" "yes" "yes" ;;
    *) t "system unit sets the user" "yes" "no" ;;
  esac
  case "$rendered" in
    *"Environment=PORT=3000"*) t "system unit sets the port" "yes" "yes" ;;
    *) t "system unit sets the port" "yes" "no" ;;
  esac
  case "$rendered" in
    *"@"*) t "no template placeholder left" "yes" "no" ;;
    *) t "no template placeholder left" "yes" "yes" ;;
  esac
  rendered="$(render_unit user)"
  case "$rendered" in
    *"User=tester"*) t "user unit omits User=" "no" "yes" ;;
    *) t "user unit omits User=" "no" "no" ;;
  esac

  printf '\n'
  if [ "$fails" -eq 0 ]; then printf 'All checks passed.\n\n'; exit 0; fi
  printf '%d check(s) failed.\n\n' "$fails"
  exit 1
}

if [ "$SELF_TEST" = 1 ]; then
  self_test
fi

printf '%s\n' "${C_BOLD}WorkBuddy Proxy installer${C_RESET}"
printf '%s\n\n' "${C_DIM}OpenAI-compatible local endpoint over WorkBuddy AI${C_RESET}"

step "Looking at this machine"
detect_os; detect_arch; detect_libc; detect_pm; detect_init

if [ -z "$RUN_USER" ]; then
  if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER:-root}" != "root" ]; then
    RUN_USER="$SUDO_USER"
  elif [ "$(id -u)" -eq 0 ]; then
    RUN_USER="root"
  else
    RUN_USER="$(id -un)"
  fi
fi

if [ -z "$RUN_HOME" ]; then
  # When the caller already has a HOME, that is the home whose tokens matter,
  # even if the service will run as root. This keeps `sudo` from moving the
  # store to /root.
  if [ "$(id -u)" -ne 0 ] && [ -n "${HOME:-}" ] && [ -d "${HOME:-}" ]; then
    RUN_HOME="$HOME"
  else
    RUN_HOME="$(getent passwd "$RUN_USER" 2>/dev/null | cut -d: -f6 || true)"
    if [ -z "$RUN_HOME" ] || [ "$RUN_HOME" = "/" ]; then
      if [ "$RUN_USER" = "root" ]; then RUN_HOME="/root"; else RUN_HOME="/home/$RUN_USER"; fi
    fi
  fi
fi

# Root is only needed for the parts that touch system paths: a unit under
# /etc/systemd, a helper in /usr/local/bin, or a prefix this user cannot write.
NEED_ROOT=1
if [ "$(id -u)" -eq 0 ]; then
  NEED_ROOT=1
elif can_write "$PREFIX" && [ "$INIT" = "systemd" ] && [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  NEED_ROOT=0
fi

info "distribution   $DISTRO_NAME"
info "architecture   $ARCH"
info "C library      $LIBC $LIBC_VERSION"
info "init system    $INIT"
info "package tool   ${PM:-none}"
info "run as         $RUN_USER"
info "home           $RUN_HOME"
info "install to     $PREFIX"

if [ "$UNINSTALL" = 0 ] && [ "$DRY_RUN" = 0 ] && [ "$REEXEC" = 0 ] && [ "$NEED_ROOT" = 1 ] && [ "$(id -u)" -ne 0 ]; then
  if [ -n "$SUDO" ]; then
    info "restarting with root rights"
    args=(--prefix "$PREFIX" --run-user "$RUN_USER" --init "$INIT_KIND" --_reexec)
    [ -n "$PORT" ] && args+=(--port "$PORT")
    [ -n "$NODE_BIN" ] && args+=(--node "$NODE_BIN")
    [ "$START_NOW" = 0 ] && args+=(--no-start)
    exec sudo "$SELF_PATH/$SELF_NAME" "${args[@]}"
  else
    warn "not running as root and sudo is unavailable"
    warn "the install can read files but cannot register a service or copy to $PREFIX"
  fi
fi

if [ "$UNINSTALL" = 1 ]; then
  do_uninstall
fi

step "Checking the tools this needs"
if [ "$DRY_RUN" = 0 ]; then ensure_download_tools; fi
good "download tools ready"

step "Preparing Node.js"
ensure_node

step "Choosing a port"
choose_port
info "the panel will listen on $PORT"

step "Installing the proxy files"
if [ "$DRY_RUN" = 1 ]; then
  info "would copy src/, package.json and README.md into $PREFIX"
else
  as_root mkdir -p "$PREFIX"
  as_root rm -rf "$PREFIX/src"
  as_root cp -R "$SELF_PATH/src" "$PREFIX/src"
  as_root cp -f "$SELF_PATH/package.json" "$PREFIX/package.json"
  if [ -f "$SELF_PATH/README.md" ]; then as_root cp -f "$SELF_PATH/README.md" "$PREFIX/README.md"; fi
  if [ -f "$SELF_PATH/INSTALL.md" ]; then as_root cp -f "$SELF_PATH/INSTALL.md" "$PREFIX/INSTALL.md"; fi
  as_root chmod -R a+rX "$PREFIX"
  good "files copied"
fi

# An instance started by hand holds the port. It has to let go before the
# service starts, otherwise the service would loop on "address in use" while
# the health check below kept talking to the old process.
if [ -n "$TAKEOVER_PID" ] && [ "$DRY_RUN" = 0 ] && [ "$START_NOW" = 1 ]; then
  step "Taking over from the running instance"
  release_port
fi

step "Registering the service"
install_service
SERVICE_STARTED=1

if [ "$START_NOW" = 1 ] && [ "$DRY_RUN" = 0 ] && [ "$INIT" != "none" ]; then
  step "Waiting for the proxy to answer"
  ok=0; i=0
  while [ "$i" -lt 40 ]; do
    if our_proxy_answers "$PORT"; then ok=1; break; fi
    sleep 0.5; i=$((i + 1))
  done
  if [ "$ok" = 1 ]; then
    good "the proxy is answering"
  else
    warn "the service is registered but has not answered yet"
    warn "check it with: ${SERVICE_NAME} logs"
  fi
fi

step "Adding the helper command"
install_helper

API_KEY=""
STORE_FILE="$RUN_HOME/.workbuddy-proxy/store.json"
if [ -r "$STORE_FILE" ]; then
  API_KEY="$(sed -n 's/.*"apiKey"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$STORE_FILE" | head -n1)"
fi

PANEL="http://127.0.0.1:${PORT}"

printf '\n%s  WorkBuddy Proxy is installed%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
printf '%s\n\n' "$C_DIM  ────────────────────────────────────────────────────────$C_RESET"

printf '  %sOpen the panel here%s\n\n' "$C_BOLD" "$C_RESET"
printf '      %s%s/%s\n\n' "$C_BLUE$C_BOLD" "$PANEL" "$C_RESET"
printf '  %sSign in with your WorkBuddy account:%s\n' "$C_BOLD" "$C_RESET"
printf '      %s/login\n\n' "$PANEL"
printf '  %sAddress and key for your other apps:%s\n' "$C_BOLD" "$C_RESET"
printf '      Base URL   %s/v1\n' "$PANEL"
printf '      API key    %s\n\n' "${API_KEY:-open the panel to read it}"
printf '  %sIt starts by itself at boot.%s\n' "$C_BOLD" "$C_RESET"
printf '      %s panel        show the panel address\n' "$SERVICE_NAME"
printf '      %s key          show the API key\n' "$SERVICE_NAME"
printf '      %s status       whether it is running\n' "$SERVICE_NAME"
printf '      %s logs         recent output\n' "$SERVICE_NAME"
printf '      %s accounts     the accounts in the pool\n\n' "$SERVICE_NAME"
printf '  %sTo remove it later:%s\n' "$C_DIM" "$C_RESET"
if [ "$PACKAGED" = 1 ]; then
  printf '      sudo sh %s --uninstall\n\n' "$(basename "${WB_ORIGIN:-$SELF_NAME}")"
else
  printf '      sudo %s --uninstall\n\n' "$SELF_PATH/$SELF_NAME"
fi
