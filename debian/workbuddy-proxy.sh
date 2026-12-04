#!/bin/sh
# workbuddy-proxy — control the installed proxy.
#
#   workbuddy-proxy panel      the address of the web panel
#   workbuddy-proxy key        the API key other apps use
#   workbuddy-proxy status     whether the service is running
#   workbuddy-proxy logs       the most recent output
#   workbuddy-proxy start      start it
#   workbuddy-proxy stop       stop it
#   workbuddy-proxy restart    restart it
#   workbuddy-proxy accounts   which accounts are in the pool
#   workbuddy-proxy capacity   per-model capacity and the credit balance
#
# The store belongs to the service account, so the two commands that read it
# run as that account.

set -e

PREFIX="/usr/lib/workbuddy-proxy"
DATA_DIR="/var/lib/workbuddy-proxy"
STORE="$DATA_DIR/.workbuddy-proxy/store.json"
PORT="${PORT:-3000}"
URL="http://127.0.0.1:$PORT"
UNIT="workbuddy-proxy"

as_service_user() {
  if [ "$(id -un 2>/dev/null)" = "workbuddy" ]; then
    "$@"
  elif command -v runuser >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
    runuser -u workbuddy -- "$@"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    sudo -u workbuddy "$@"
  else
    "$@"
  fi
}

node_bin() {
  command -v node 2>/dev/null || echo /usr/bin/node
}

# called through the -setup name, the only sensible action is the setup itself
case "$(basename "$0")" in
  *-setup) set -- setup ;;
esac

case "$1" in
  panel|url)
    echo "$URL/"
    ;;

  key)
    # The store belongs to the service account, so a plain user cannot read it.
    # The running server publishes this one value on loopback, which is the same
    # key the panel shows, so ask it rather than the file.
    if command -v curl >/dev/null 2>&1; then
      out="$(curl -fsS --max-time 5 "$URL/v1/key" 2>/dev/null || true)"
      if [ -n "$out" ]; then
        printf '%s\n' "$out" | sed -n 's/.*"apiKey"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'
        exit 0
      fi
    fi
    # the server is not answering: fall back to the file, readable or not
    if [ -r "$STORE" ]; then
      sed -n 's/.*"apiKey"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$STORE" | head -n1
    else
      echo "the service is not answering and its store needs root; try: sudo $0 key" >&2
      exit 1
    fi
    ;;

  status)
    if [ -d /run/systemd/system ]; then
      systemctl status "$UNIT" --no-pager 2>/dev/null || systemctl --user status "$UNIT" --no-pager 2>/dev/null ||
        echo "the service is not registered"
    elif command -v rc-service >/dev/null 2>&1; then
      rc-service "$UNIT" status
    elif command -v sv >/dev/null 2>&1; then
      sv status "$UNIT"
    elif [ -x "/etc/init.d/$UNIT" ]; then
      "/etc/init.d/$UNIT" status
    elif command -v curl >/dev/null 2>&1; then
      curl -fsS "$URL/health" || echo "not answering on $URL"
    else
      echo "no init system found and the panel does not answer"
    fi
    ;;

  logs)
    if [ -d /run/systemd/system ]; then
      journalctl -u "$UNIT" -n 60 --no-pager 2>/dev/null || journalctl --user -u "$UNIT" -n 60 --no-pager 2>/dev/null ||
        echo "no journal entries"
    else
      tail -n 60 "/var/log/$UNIT.log" 2>/dev/null || echo "no log file"
    fi
    ;;

  start|stop|restart)
    if [ -d /run/systemd/system ]; then
      systemctl "$1" "$UNIT" 2>/dev/null || systemctl --user "$1" "$UNIT"
    elif command -v rc-service >/dev/null 2>&1; then
      rc-service "$UNIT" "$1"
    elif command -v sv >/dev/null 2>&1; then
      sv "$1" "$UNIT"
    else
      "/etc/init.d/$UNIT" "$1"
    fi
    ;;

  accounts)
    # the same reasoning as `key`: the store is private to the service account,
    # and the running server already answers this on loopback
    if command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1 &&
       curl -fsS --max-time 8 "$URL/accounts.json" -o /tmp/.wbp-acc.$$ 2>/dev/null; then
      node -e '
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        for (const a of j.accounts) {
          const bits = [a.label.padEnd(34)];
          if (a.primary) bits.push("(primary)");
          if (a.disabled) bits.push("[disabled]");
          if (a.needsLogin) bits.push("[needs sign-in]");
          if (a.cooling) bits.push(`[resting ${a.cooldownSeconds}s]`);
          console.log(bits.join(" "));
        }
      ' /tmp/.wbp-acc.$$ 2>/dev/null && { rm -f /tmp/.wbp-acc.$$; exit 0; }
      rm -f /tmp/.wbp-acc.$$
    fi
    NODE="$(node_bin)"
    as_service_user env HOME="$DATA_DIR" "$NODE" "$PREFIX/src/index.js" --accounts
    ;;

  capacity)
    # the panel page and the JSON behind it already carry this
    if command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1 &&
       curl -fsS --max-time 12 "$URL/capacity.json" -o /tmp/.wbp-cap.$$ 2>/dev/null; then
      node -e '
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        if (j.credits) console.log(`credits left: ${j.credits.remain} of ${j.credits.total} across ${j.credits.known} account(s)`);
        for (const m of j.models) {
          const bits = [`ready ${m.ready}`];
          if (m.out) bits.push(`out ${m.out}`);
          if (m.blocked) bits.push(`blocked ${m.blocked}`);
          if (m.nextResetAt) bits.push(`reset ${new Date(m.nextResetAt).toLocaleString()}`);
          console.log(`${m.id.padEnd(28)} ${bits.join("  ")}`);
        }
        if (!j.models.length) console.log("every model is available on every account");
      ' /tmp/.wbp-cap.$$ 2>/dev/null && { rm -f /tmp/.wbp-cap.$$; exit 0; }
      rm -f /tmp/.wbp-cap.$$
    fi
    NODE="$(node_bin)"
    as_service_user env HOME="$DATA_DIR" "$NODE" "$PREFIX/src/index.js" --capacity
    ;;

  setup)
    exec "$PREFIX/setup.sh"
    ;;

  *)
    cat <<'TEXT'
usage: workbuddy-proxy {panel|key|status|logs|start|stop|restart|accounts|capacity|setup}

  panel      the address of the web panel
  key        the API key other apps use
  status     whether the service is running
  logs       the most recent output
  start      start it
  stop       stop it
  restart    restart it
  accounts   which accounts are in the pool
  capacity   per-model capacity and the credit balance
  setup      install a Node.js 18 or newer if it is missing
TEXT
    ;;
esac
