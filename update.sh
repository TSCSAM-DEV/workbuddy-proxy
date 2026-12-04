#!/usr/bin/env bash
# =============================================================================
#  update.sh — put the freshly built package on this machine in one step.
#
#  apt stops the service, unpacks the new files, runs the maintainer script and
#  starts the service again as a single transaction, so the panel is unavailable
#  for about a second and never left half-installed. If the package fails to
#  install, apt leaves the previous version in place and running.
#
#      sudo ./update.sh
#
#  It needs root because the program lives in /opt or /usr and the service is
#  registered with systemd.
# =============================================================================

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# the newest package in dist/, whatever version it carries
DEB="$(ls -1t "$HERE"/dist/workbuddy-proxy_*_all.deb 2>/dev/null | head -n1)"

[ -n "$DEB" ] && [ -f "$DEB" ] || { echo "no package in $HERE/dist" >&2; echo "build it with ./build-deb.sh" >&2; exit 1; }

if [ "$(id -u)" -ne 0 ]; then
  echo "this needs root:"
  echo "  sudo $0"
  exit 1
fi

echo "==> installing $DEB"
# --allow-downgrades keeps a re-install of the same version working, and
# DEBIAN_FRONTEND keeps a missing question from stopping the transaction
DEBIAN_FRONTEND=noninteractive apt-get install -y --allow-downgrades --reinstall "$DEB"

echo
echo "==> waiting for the panel"
for i in $(seq 1 30); do
  if curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:3000/health 2>/dev/null; then
    echo "    it answers on http://127.0.0.1:3000/"
    exit 0
  fi
  sleep 1
done

echo "    it did not answer in 30 seconds; check the log:"
echo "      journalctl -u workbuddy-proxy -n 40 --no-pager"
exit 1
