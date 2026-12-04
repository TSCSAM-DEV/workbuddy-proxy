#!/usr/bin/env bash
# =============================================================================
#  build-windows.sh — assemble workbuddy-proxy_<version>_windows.zip
#
#  The archive is what a Windows user downloads: the program files, a double-
#  clickable installer, a run-without-installing launcher, and the docs. Node.js
#  is not bundled; the installer fetches it when it is missing (winget, then
#  Chocolatey, then the official portable build), so the download stays small
#  and the machine ends up with a Node.js it can update on its own.
#
#      ./build-windows.sh
#      ./build-windows.sh --test     also check the archive's contents
# =============================================================================

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

VERSION="$(sed -n '1s/.*(\([^)]*\)).*/\1/p' debian/changelog)"
[ -n "$VERSION" ] || { echo "cannot read the version from debian/changelog" >&2; exit 1; }

OUT="$HERE/dist"
NAME="workbuddy-proxy_${VERSION}_windows"
ZIP="$OUT/${NAME}.zip"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

STAGE="$TMP/$NAME"
mkdir -p "$STAGE"

echo "==> staging the Windows tree"
cp -R src "$STAGE/src"
for f in package.json README.md INSTALL.md LICENSE windows/install.ps1 windows/install.cmd windows/run.cmd; do
  [ -f "$f" ] && cp "$f" "$STAGE/$(basename "$f")"
done

# Windows users read the Windows instructions first
cat > "$STAGE/START-HERE.txt" <<'TEXT'
WorkBuddy Proxy for Windows 10 and 11
=====================================

Install it
----------
1. Right-click install.cmd and choose "Run as administrator" for a machine-wide
   install, or double-click it for an install under your own account.
2. The window shows each step. Node.js is installed automatically when it is
   missing (winget, then Chocolatey, then the official portable build).
3. At the end the panel address is printed and your browser opens it.
4. In the panel, press "Sign in" once and finish the sign-in in the browser.

That is all. The proxy starts with Windows from then on.

Panel
-----
http://127.0.0.1:3000/
http://127.0.0.1:3000/login

Use it in a client
------------------
Base URL   http://127.0.0.1:3000/v1
API key    shown on the panel's Dashboard page
Model      deepseek-v4.1-flash  (or any id from the Models page)

Run without installing
----------------------
Double-click run.cmd. It needs Node.js already installed:
    winget install OpenJS.NodeJS.LTS

Remove it
---------
install.cmd -Uninstall

Where things live
-----------------
Program     %LOCALAPPDATA%\WorkBuddyProxy
Sign-in     %USERPROFILE%\.workbuddy-proxy
TEXT

# A UTF-8 BOM keeps older Notepad and cmd.exe from mangling the file
printf '\xEF\xBB\xBF' | cat - "$STAGE/START-HERE.txt" > "$STAGE/START-HERE.tmp"
mv "$STAGE/START-HERE.tmp" "$STAGE/START-HERE.txt"

# the two entry points must keep CRLF line endings for cmd.exe
for f in install.cmd run.cmd; do
  if [ -f "$STAGE/$f" ]; then
    sed -i 's/\r$//; s/$/\r/' "$STAGE/$f"
  fi
done

echo "==> building $ZIP"
mkdir -p "$OUT"
rm -f "$ZIP"
# A fixed timestamp on every entry, and entries added in sorted order, so two
# builds of the same sources produce the same archive.
STAMP="${SOURCE_DATE_EPOCH:-1796346000}"
find "$STAGE" -exec touch -d "@$STAMP" {} + 2>/dev/null || true
( cd "$TMP" && find "$NAME" -type f | sort | TZ=UTC zip -q -9 -X -@ "$ZIP" )

echo
echo "Built:"
echo "  $ZIP"
echo "  version  $VERSION"
echo "  size     $(du -h "$ZIP" | awk '{print $1}')"
echo "  sha256   $(sha256sum "$ZIP" | awk '{print $1}')"
echo

if [ "${1:-}" = "--test" ]; then
  echo "==> checking the archive"
  unzip -l "$ZIP" | sed -n '4,25p'
  echo
  for f in "$NAME/install.cmd" "$NAME/install.ps1" "$NAME/run.cmd" "$NAME/src/index.js" "$NAME/START-HERE.txt" "$NAME/LICENSE"; do
    if unzip -l "$ZIP" | grep -F "$f" >/dev/null; then echo "  present: $f"; else echo "  MISSING: $f"; exit 1; fi
  done
  echo
  echo "==> checking line endings"
  if unzip -p "$ZIP" "$NAME/install.cmd" | grep -q $'\r'; then echo "  install.cmd has CRLF"; else echo "  install.cmd MISSING CRLF"; exit 1; fi
  if unzip -p "$ZIP" "$NAME/run.cmd" | grep -q $'\r'; then echo "  run.cmd has CRLF"; else echo "  run.cmd MISSING CRLF"; exit 1; fi
  echo
  echo "==> checking for personal data"
  # A shipped file must not carry a home path, a personal e-mail, or a live key.
  # The documentation uses a placeholder key made of x's, which is not a secret,
  # so it is removed before the check rather than matched.
  if unzip -p "$ZIP" |
       sed 's/wbp-x\{8,\}/wbp-PLACEHOLDER/g' |
       grep -aiE "/(home|media|Users)/[a-z0-9._-]+/|[a-z0-9._%+-]+@(gmail|yahoo|outlook|hotmail)\.|wbp-[A-Za-z0-9_-]{16,}|github_pat_" >/dev/null; then
    echo "  PERSONAL DATA FOUND"; exit 1
  fi
  echo "  no personal data"
  echo "  all checks passed"
fi
