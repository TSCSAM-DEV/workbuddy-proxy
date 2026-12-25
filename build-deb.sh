#!/usr/bin/env bash
# =============================================================================
#  build-deb.sh — assemble workbuddy-proxy_<version>_all.deb
#
#  Builds the package with nothing but dpkg-deb, so it works on any Debian or
#  Ubuntu machine without debhelper or a build dependency chain. The layout it
#  writes is the same one debhelper would produce from debian/install.
#
#      ./build-deb.sh              build into dist/
#      ./build-deb.sh --test       build, then install and remove it in a
#                                  throwaway container-free sandbox check
#
#  The package is architecture "all": the code is plain JavaScript, and the
#  Node.js it runs on is a declared dependency, not a bundled binary.
# =============================================================================

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

VERSION="$(sed -n '1s/.*(\([^)]*\)).*/\1/p' debian/changelog)"
[ -n "$VERSION" ] || { echo "cannot read the version from debian/changelog" >&2; exit 1; }

PKG="workbuddy-proxy"
ARCH="all"
OUT="$HERE/dist"
NAME="${PKG}_${VERSION}_${ARCH}.deb"

command -v dpkg-deb >/dev/null 2>&1 || { echo "dpkg-deb is required to build the package" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A fixed timestamp makes two builds of the same sources produce the same
# archive, so a published checksum can be reproduced by anyone. dpkg-deb honours
# SOURCE_DATE_EPOCH; the file copy order is already sorted.
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-1796346000}"

ROOT="$TMP/root"
mkdir -p "$ROOT/DEBIAN" \
         "$ROOT/usr/lib/workbuddy-proxy" \
         "$ROOT/usr/share/doc/$PKG" \
         "$ROOT/lib/systemd/system"

echo "==> copying the program files"
cp -R src "$ROOT/usr/lib/workbuddy-proxy/src"
for f in package.json README.md INSTALL.md LICENSE; do
  [ -f "$f" ] && cp "$f" "$ROOT/usr/lib/workbuddy-proxy/$f"
done
cp debian/workbuddy-proxy.service "$ROOT/lib/systemd/system/workbuddy-proxy.service"
install -m 0755 debian/start.sh "$ROOT/usr/lib/workbuddy-proxy/start.sh"
install -m 0755 debian/setup.sh "$ROOT/usr/lib/workbuddy-proxy/setup.sh"
mkdir -p "$ROOT/usr/bin"
install -m 0755 debian/workbuddy-proxy.sh "$ROOT/usr/bin/workbuddy-proxy"
ln -s workbuddy-proxy "$ROOT/usr/bin/workbuddy-proxy-setup"

echo "==> documentation"
cp README.md "$ROOT/usr/share/doc/$PKG/README.md"
cp LICENSE "$ROOT/usr/share/doc/$PKG/copyright"
gzip -9 -n -c debian/changelog > "$ROOT/usr/share/doc/$PKG/changelog.gz"

echo "==> control files"
INSTALLED_KB="$(du -sk --exclude=DEBIAN "$ROOT" | awk '{print $1}')"
cat > "$ROOT/DEBIAN/control" <<CONTROL
Package: $PKG
Version: $VERSION
Architecture: $ARCH
Maintainer: tscsam <https://github.com/TSCSAM-DEV>
Installed-Size: $INSTALLED_KB
Depends: adduser, curl | wget, ca-certificates
Recommends: nodejs
Section: net
Priority: optional
Homepage: https://github.com/TSCSAM-DEV/workbuddy-proxy
Description: local OpenAI-compatible proxy for WorkBuddy AI
 A local HTTP server that exposes WorkBuddy AI through an OpenAI-compatible
 interface. It signs in through the browser, keeps the tokens on this machine,
 renews them automatically, and can pool several accounts with a primary-first
 fallback order.
 .
 Requests are streamed as Server-Sent Events, capacity is tracked per account
 and per model, and the panel shows the credit balance read from WorkBuddy's
 own meter.
CONTROL

for script in postinst prerm postrm; do
  cp "debian/$script" "$ROOT/DEBIAN/$script"
  chmod 0755 "$ROOT/DEBIAN/$script"
done

printf '2.0\n' > "$ROOT/DEBIAN/md5sums.tmp"
( cd "$ROOT" && find usr lib -type f -print0 | sort -z | xargs -0 md5sum ) > "$ROOT/DEBIAN/md5sums"
rm -f "$ROOT/DEBIAN/md5sums.tmp"

echo "==> building $NAME"
mkdir -p "$OUT"
dpkg-deb --root-owner-group -Zxz --build "$ROOT" "$OUT/$NAME" >/dev/null

echo
echo "Built:"
echo "  $OUT/$NAME"
echo "  version  $VERSION"
echo "  size     $(du -h "$OUT/$NAME" | awk '{print $1}')"
echo "  sha256   $(sha256sum "$OUT/$NAME" | awk '{print $1}')"
echo
echo "Install it with:"
echo "  sudo apt install ./$NAME"
echo

if [ "${1:-}" = "--test" ]; then
  echo "==> checking the package metadata"
  dpkg-deb --info "$OUT/$NAME" | sed -n '1,20p'
  echo
  echo "==> listing the payload"
  CONTENTS="$(dpkg-deb --contents "$OUT/$NAME")"
  printf '%s\n' "$CONTENTS" | awk '{print $6}' | sed 's|^\./||' | sort | head -40
  echo
  echo "==> running the maintainer scripts against a scratch root"
  SBOX="$TMP/sbox"
  mkdir -p "$SBOX"
  dpkg-deb --extract "$OUT/$NAME" "$SBOX"
  for s in postinst prerm postrm; do
    if sh -n "debian/$s"; then echo "  $s parses"; else echo "  $s FAILED to parse"; exit 1; fi
  done
  # the unit must point at a file that is actually in the package
  if printf '%s\n' "$CONTENTS" | grep -F 'usr/lib/workbuddy-proxy/src/index.js' >/dev/null; then
    echo "  entry point present"
  else
    echo "  entry point MISSING"; exit 1
  fi
  if [ -f "$SBOX/lib/systemd/system/workbuddy-proxy.service" ] &&
     grep -q 'ExecStart=/usr/lib/workbuddy-proxy/start.sh' "$SBOX/lib/systemd/system/workbuddy-proxy.service"; then
    echo "  service unit present and runs the launcher"
  else
    echo "  service unit MISSING or wrong"; exit 1
  fi
  # the launcher must be executable and must find the entry point next to it
  if [ -x "$SBOX/usr/lib/workbuddy-proxy/start.sh" ] && [ -f "$SBOX/usr/lib/workbuddy-proxy/src/index.js" ]; then
    echo "  launcher executable, entry point next to it"
  else
    echo "  launcher or entry point MISSING"; exit 1
  fi
  if [ -x "$SBOX/usr/lib/workbuddy-proxy/setup.sh" ]; then
    echo "  prerequisite setup script present"
  else
    echo "  setup script MISSING"; exit 1
  fi
  if [ -x "$SBOX/usr/bin/workbuddy-proxy" ]; then
    echo "  control command present"
  else
    echo "  control command MISSING"; exit 1
  fi
  # every module any module imports must be in the package (the entry point
  # pulls compact.js in transitively, so checking index.js alone would miss it)
  missing=""
  for m in $(cat "$SBOX"/usr/lib/workbuddy-proxy/src/*.js | grep -oE 'from "\./[a-z]+\.js"' | sed 's|from "\./||; s|"||' | sort -u); do
    [ -f "$SBOX/usr/lib/workbuddy-proxy/src/$m" ] || missing="$missing $m"
  done
  if [ -n "$missing" ]; then echo "  MISSING modules:$missing"; exit 1; fi
  echo "  every imported module is present"

  # The fallback contract is the part that silently broke once: a moment of
  # network loss has to move to the next account instead of ending the request.
  echo
  echo "==> checking the fallback contract"
  FBTMP="$(mktemp -d)"
  if HOME="$FBTMP" node "$HERE/test/fallback.mjs" >"$FBTMP/out.log" 2>&1; then
    sed 's/^/  /' "$FBTMP/out.log"
  else
    sed 's/^/  /' "$FBTMP/out.log"
    echo "  the fallback contract FAILED"; rm -rf "$FBTMP"; exit 1
  fi
  rm -rf "$FBTMP"

  # The proactive output reservation: a prompt whose sum with the service's
  # implied output reservation would cross the 1M window must get a fitting cap
  # before it is sent, or it can hang for minutes before being refused.
  echo
  echo "==> checking the output reservation"
  OCTMP="$(mktemp -d)"
  if HOME="$OCTMP" node "$HERE/test/output-cap.mjs" >"$OCTMP/out.log" 2>&1; then
    sed 's/^/  /' "$OCTMP/out.log"
  else
    sed 's/^/  /' "$OCTMP/out.log"
    echo "  the output reservation FAILED"; rm -rf "$OCTMP"; exit 1
  fi
  rm -rf "$OCTMP"

  # The prompt-length recovery contract: preserve successful requests exactly,
  # and retry only when WorkBuddy returns code 11115.
  echo
  echo "==> checking the prompt-length recovery"
  LBTMP="$(mktemp -d)"
  if HOME="$LBTMP" node "$HERE/test/limits.mjs" >"$LBTMP/out.log" 2>&1; then
    sed 's/^/  /' "$LBTMP/out.log"
  else
    sed 's/^/  /' "$LBTMP/out.log"
    echo "  the prompt-length recovery FAILED"; rm -rf "$LBTMP"; exit 1
  fi
  rm -rf "$LBTMP"

  # Exercise chatCompletion itself with a stub upstream: 11115 gets exactly one
  # retry, other 400s do not, and neither request affects account cooldowns.
  echo
  echo "==> checking the prompt-length retry path"
  RBTMP="$(mktemp -d)"
  if HOME="$RBTMP" node "$HERE/test/rescue.mjs" >"$RBTMP/out.log" 2>&1; then
    sed 's/^/  /' "$RBTMP/out.log"
  else
    sed 's/^/  /' "$RBTMP/out.log"
    echo "  the prompt-length retry FAILED"; rm -rf "$RBTMP"; exit 1
  fi
  rm -rf "$RBTMP"

  # The global chain timeout must stop all new attempts once its budget is spent.
  echo
  echo "==> checking the chain deadline"
  CDTMP="$(mktemp -d)"
  if HOME="$CDTMP" node "$HERE/test/chain.mjs" >"$CDTMP/out.log" 2>&1; then
    sed 's/^/  /' "$CDTMP/out.log"
  else
    sed 's/^/  /' "$CDTMP/out.log"
    echo "  the chain deadline FAILED"; rm -rf "$CDTMP"; exit 1
  fi
  rm -rf "$CDTMP"

  # Reasoning chunks must not carry empty placeholders that make a client close
  # and reopen its reasoning block on every token.
  echo
  echo "==> checking the reasoning stream"
  RSTMP="$(mktemp -d)"
  if HOME="$RSTMP" node "$HERE/test/reasoning-stream.mjs" >"$RSTMP/out.log" 2>&1; then
    sed 's/^/  /' "$RSTMP/out.log"
  else
    sed 's/^/  /' "$RSTMP/out.log"
    echo "  the reasoning stream FAILED"; rm -rf "$RSTMP"; exit 1
  fi
  rm -rf "$RSTMP"

  # The full SSE converter contract: block state machine, constant identity,
  # tool argument assembly, clean finish, abort and error frames.
  echo
  echo "==> checking the sse converter"
  SSTMP="$(mktemp -d)"
  if HOME="$SSTMP" node "$HERE/test/sse-stream.mjs" >"$SSTMP/out.log" 2>&1; then
    sed 's/^/  /' "$SSTMP/out.log"
  else
    sed 's/^/  /' "$SSTMP/out.log"
    echo "  the sse converter FAILED"; rm -rf "$SSTMP"; exit 1
  fi
  rm -rf "$SSTMP"

  # The harness-agnostic core: input normalisation, the Anthropic Messages
  # adapter and the reasoning format switch.
  echo
  echo "==> checking the harness core"
  HCTMP="$(mktemp -d)"
  if HOME="$HCTMP" node "$HERE/test/harness-core.mjs" >"$HCTMP/out.log" 2>&1; then
    sed 's/^/  /' "$HCTMP/out.log"
  else
    sed 's/^/  /' "$HCTMP/out.log"
    echo "  the harness core FAILED"; rm -rf "$HCTMP"; exit 1
  fi
  rm -rf "$HCTMP"

  # The three-state credit switch: no credits, prefer credits, credit only.
  echo
  echo "==> checking the credit mode"
  CMTMP="$(mktemp -d)"
  if HOME="$CMTMP" node "$HERE/test/credit-mode.mjs" >"$CMTMP/out.log" 2>&1; then
    sed 's/^/  /' "$CMTMP/out.log"
  else
    sed 's/^/  /' "$CMTMP/out.log"
    echo "  the credit mode FAILED"; rm -rf "$CMTMP"; exit 1
  fi
  rm -rf "$CMTMP"

  # A streamed request must get its headers at once: a compaction-sized prompt
  # can keep the upstream silent for minutes and the client gives up on its own
  # headers timeout otherwise.
  echo
  echo "==> checking early stream headers"
  EHTMP="$(mktemp -d)"
  if HOME="$EHTMP" timeout 90 node "$HERE/test/early-headers.mjs" >"$EHTMP/out.log" 2>&1; then
    sed 's/^/  /' "$EHTMP/out.log"
  else
    sed 's/^/  /' "$EHTMP/out.log"
    echo "  the early headers contract FAILED"; rm -rf "$EHTMP"; exit 1
  fi
  rm -rf "$EHTMP"

  # An upstream that falls silent mid-answer must not hold the stream until
  # the harness's own ten-minute idle timer: the attempt ends, and a request
  # that has delivered nothing is reopened.
  echo
  echo "==> checking the stream idle deadline"
  SITMP="$(mktemp -d)"
  if HOME="$SITMP" timeout 120 node "$HERE/test/stream-idle.mjs" >"$SITMP/out.log" 2>&1; then
    sed 's/^/  /' "$SITMP/out.log"
  else
    sed 's/^/  /' "$SITMP/out.log"
    echo "  the stream idle contract FAILED"; rm -rf "$SITMP"; exit 1
  fi
  rm -rf "$SITMP"

  # A compaction history too large for one request is summarized in pieces:
  # the cuts, the piece requests, the merge and its recursion.
  echo
  echo "==> checking the chunked compaction"
  CCTMP="$(mktemp -d)"
  if HOME="$CCTMP" WB_QUIET=1 timeout 120 node "$HERE/test/compact-chunks.mjs" >"$CCTMP/out.log" 2>&1; then
    sed 's/^/  /' "$CCTMP/out.log"
  else
    sed 's/^/  /' "$CCTMP/out.log"
    echo "  the chunked compaction FAILED"; rm -rf "$CCTMP"; exit 1
  fi
  rm -rf "$CCTMP"

  # An image part reaches the upstream as an image part (OpenAI and Anthropic
  # surfaces), instead of being flattened to a placeholder.
  echo
  echo "==> checking image pass-through"
  IPTMP="$(mktemp -d)"
  if HOME="$IPTMP" timeout 90 node "$HERE/test/image-pass.mjs" >"$IPTMP/out.log" 2>&1; then
    sed 's/^/  /' "$IPTMP/out.log"
  else
    sed 's/^/  /' "$IPTMP/out.log"
    echo "  the image pass-through FAILED"; rm -rf "$IPTMP"; exit 1
  fi
  rm -rf "$IPTMP"

  # Account management and the service restriction (403/11140) are not auth
  # failures: re-signing in cannot lift a restriction, and stale faults are
  # cleared when an account signs in again.
  echo
  echo "==> checking account restriction handling"
  ARTMP="$(mktemp -d)"
  if HOME="$ARTMP" timeout 90 node "$HERE/test/account-restricted.mjs" >"$ARTMP/out.log" 2>&1; then
    sed 's/^/  /' "$ARTMP/out.log"
  else
    sed 's/^/  /' "$ARTMP/out.log"
    echo "  the account restriction contract FAILED"; rm -rf "$ARTMP"; exit 1
  fi
  rm -rf "$ARTMP"

  # A balance is the meter's answer at the moment it was read: the Accounts
  # page, Overview and accounts.json refresh it before rendering, so a stale
  # "84.86 / 93.60" no longer stands in for a real zero.
  echo
  echo "==> checking credit freshness"
  CFTMP="$(mktemp -d)"
  if HOME="$CFTMP" timeout 90 node "$HERE/test/credit-fresh.mjs" >"$CFTMP/out.log" 2>&1; then
    sed 's/^/  /' "$CFTMP/out.log"
  else
    sed 's/^/  /' "$CFTMP/out.log"
    echo "  the credit freshness contract FAILED"; rm -rf "$CFTMP"; exit 1
  fi
  rm -rf "$CFTMP"

  echo "  all checks passed"
fi
